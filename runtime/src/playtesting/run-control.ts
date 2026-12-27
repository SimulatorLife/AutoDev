/**
Runtime-owned Playtest run control: approved run lifecycle, evidence and analyst dispatch behind the MCP gateway and Control API.
*/
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
    assertPlaytestAssignmentManifest,
    assertPlaytestEpisodeToolEvent,
    canonicalPlaytestJson,
    type ControlApiPlaytestingCapabilitiesResponse,
    isPlaytestSymptomObserved,
    PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTEST_VISUAL_OBSERVATION_SCHEMA,
    type PlaytestArtifactReference,
    type PlaytestAssignmentManifest,
    type PlaytestAssignmentManifestDraft,
    playtestAssignmentManifestHashInput,
    type PlaytestAssignmentOutcome,
    type PlaytestAssignmentTerminalState,
    type PlaytestBatch,
    type PlaytestBatchCancellationReason,
    playtestBatchCountsFromAssignments,
    playtestBatchTerminalState,
    type PlaytestCompletionCounts,
    type PlaytestDiscoveryEvidencePacket,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestEpisodeState,
    type PlaytestEpisodeToolEvent,
    type PlaytestEvidenceLocator,
    type PlaytestFinding,
    type PlaytestLaunchRequest,
    playtestLaunchRequestSchema,
    type PlaytestMissingReason,
    type PlaytestPlayerDebrief,
    playtestReproductionOutcome,
    type PlaytestReproductionSymptom,
    type PlaytestRunAssignmentOutcome,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS,
    PLAYTESTS_MEASUREMENT_VERSION,
    type PlaytestSessionReference,
    type PlaytestVisualBatchAssignment,
    playtestVisualEpisodeRecordId,
    recordedPlaytestLaunchSource,
    type WorkspacePlaytestingGrant,
    workspacePlaytestingLimitsAbove
} from "@simulatorlife/autodev-core";
import { ConfigRepository, type WorkspaceCatalogRead } from "@simulatorlife/autodev-data";
import {
    PlaytestInvalidCursorError,
    type PlaytestLaunchIntent,
    type PlaytestRepository,
    PlaytestSourceUnavailableError
} from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestingGrantRepository } from "@simulatorlife/autodev-data/workspaces";

import type { PlaytestingReadRepository } from "../control-api/playtesting.ts";
import { didSettleWithin } from "../shared/bounded-wait.ts";
import { mapConcurrentOrdered } from "../shared/map-concurrent-ordered.ts";
import { writeErrorLine } from "../shared/output.ts";
import { resolveRuntimePackageManifest, resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";
import { createKeyedSerialQueue } from "../shared/serial-queue.ts";
import { type AgentEpisodeExit, type AgentEpisodeResult, episodeLaunchEvidence, runAgentEpisode } from "./agent-episode.ts";
import type { PlaytestAnalystProcess, PlaytestAnalystProcessInput, PlaytestAnalystProcessResult } from "./analyst-process.ts";
import { type PlaytestArtifactStore } from "./artifact-store.ts";
import { projectPlaytestingCapabilities } from "./capabilities.ts";
import { preparePlaytestDiscoveryEvidencePacket } from "./discovery-review.ts";
import { PlaytestEpisodeToolRegistry } from "./episode-tools/episode-tool-registry.ts";
import { type GameSession, GameSessionSandbox, type OpenGameSessionResult } from "./game-session/index.ts";
import type { PlaytestPlayerLauncher } from "./player-process.ts";
import { createPlaytestReplayLauncher, playtestReplayPlayerIdentity, type PlaytestReplayProgress, replayedPlaytestCalls } from "./replay-player.ts";
import {
    isPlaytestVisualBrowserDriverAvailable,
    PlaytestVisualBrowserDriver,
    PlaytestVisualBrowserDriverError,
    type PlaytestVisualDriverOpener
} from "./visual-browser-driver.ts";

type KeyedSerialQueue = ReturnType<typeof createKeyedSerialQueue>;

export class PlaytestMcpAuthorizationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PlaytestMcpAuthorizationError";
    }
}

export class PlaytestMcpValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PlaytestMcpValidationError";
    }
}

export class PlaytestSessionContextError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
        this.name = "PlaytestSessionContextError";
    }
}

/**
Why an authorized, well-formed launch was refused, and the HTTP status each
refusal answers with.
*/
export const PLAYTEST_LAUNCH_REFUSAL_STATUSES = {
    autodev_control_playtesting_capability_revision_changed: 409,
    autodev_control_playtesting_launch_source_unavailable: 409,
    autodev_control_playtesting_grant_required: 409,
    autodev_control_playtesting_grant_store_unavailable: 503,
    autodev_control_playtesting_url_not_granted: 403,
    autodev_control_playtesting_url_operator_required: 403,
    autodev_control_playtesting_limits_above_grant: 400,
    autodev_control_playtesting_persona_unavailable: 400,
    autodev_control_playtesting_reproduction_invalid: 400,
    autodev_control_playtesting_reproduction_source_unavailable: 409
} as const;

export type PlaytestLaunchRefusal = keyof typeof PLAYTEST_LAUNCH_REFUSAL_STATUSES;

export function isPlaytestLaunchRefusal(code: string): code is PlaytestLaunchRefusal {
    return Object.hasOwn(PLAYTEST_LAUNCH_REFUSAL_STATUSES, code);
}

export class PlaytestLaunchRefusedError extends PlaytestSessionContextError {
    constructor(code: PlaytestLaunchRefusal, message: string) {
        super(PLAYTEST_LAUNCH_REFUSAL_STATUSES[code], code, message);
        this.name = "PlaytestLaunchRefusedError";
    }
}

export class PlaytestMcpConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PlaytestMcpConflictError";
    }
}

export class PlaytestReviewNarrativeValidationError extends Error {
    constructor() {
        super(
            "Review narrative fields must contain at least three words and sixteen characters. Add packet-specific detail or an evidence-based reason for unavailable sections; compact experiment controls are allowed."
        );
        this.name = "PlaytestReviewNarrativeValidationError";
    }
}

/**
An analyst dispatch whose selection the run owner refuses: too few or too
many sessions, or one named twice. The caller is already authorized, so the
reason is its to read.
*/
export class PlaytestAnalysisSelectionError extends Error {
    constructor() {
        super(`A discovery review covers between 1 and ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} distinct sessions.`);
        this.name = "PlaytestAnalysisSelectionError";
    }
}

/**
Refuse a selection one analyst cannot review: no sessions, more than the
packet holds, or one named twice.
*/
function assertAnalysisSelection(episodeIds: readonly string[]): void {
    if (episodeIds.length === 0 || episodeIds.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS || new Set(episodeIds).size !== episodeIds.length) {
        throw new PlaytestAnalysisSelectionError();
    }
}

class PlaytestReviewGroundingValidationError extends Error {
    constructor(detail: string) {
        super(`Review narrative is not grounded in the selected packet: ${detail}`);
        this.name = "PlaytestReviewGroundingValidationError";
    }
}

export class PlaytestMcpUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PlaytestMcpUnavailableError";
    }
}

/**
Trusted Runtime identity accepted by the reusable playtesting run owner.
*/
export interface PlaytestRunControlActor {
    readonly workspaceId: string;
    readonly role: string;
    readonly actor: string;
    readonly taskId?: string;
    readonly runId?: string;
    /**
  Trusted Runtime analysis task id; present only in an analyst process.
  */
    readonly analysisId?: string;
}

export interface PlaytestMcpSession extends PlaytestRunControlActor {
    readonly repositoryRoot?: string | null;
    /**
  Set only by the Control API when it authenticated a Console operator
  itself. A role the caller names, a scoped service credential or an MCP
  call never sets it; choosing a URL to play requires it.
  */
    readonly operatorAuthenticated?: true;
    /**
  Runtime-bound packet selection for a dispatched analyst task.
  */
    readonly selectedEpisodeIds?: readonly string[];
}

export interface PlaytestActiveRunSummary {
    readonly batchId: string;
    readonly assignmentCount: number;
    readonly createdAt: string;
    readonly sessions: readonly PlaytestSessionReference[];
    /**
  The same owner-read status the single-batch status route returns, so one
  workspace-scoped list renders every nonterminal batch without a second
  status authority or one request per batch.
  */
    readonly status: PlaytestRunStatus;
}

export interface PlaytestRunCancellationResult {
    readonly batchId: string;
    readonly cancellationRequested: boolean;
}

export interface PlaytestRunStatus {
    readonly batchId: string;
    readonly status: "running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated";
    readonly cancellationReason: RunCancellationReason | null;
    readonly result: unknown | null;
    readonly error: {
        readonly code: string;
        readonly category: string;
        readonly retryable: boolean;
        readonly message: string;
    } | null;
}

export interface PlaytestLaunchIntentRepository {
    getLaunchIntent(workspaceId: string, actorId: string, requestId: string): Promise<PlaytestLaunchIntent | null>;
    insertLaunchIntent(intent: PlaytestLaunchIntent): Promise<void>;
}

export interface PlaytestRunStartReceipt {
    readonly batchId: string;
    readonly assignmentCount: number;
    readonly assignmentIds: readonly string[];
    readonly sessions: readonly PlaytestSessionReference[];
    readonly createdAt: string;
    readonly status: PlaytestRunStatus["status"];
}

export interface PlaytestRunRequestLookup {
    readonly requestId: string;
    readonly state: "not-found" | "expired" | "pending" | "accepted";
    readonly batchId: string | null;
    readonly assignmentCount: number | null;
    readonly assignmentIds: readonly string[];
    readonly sessions: readonly PlaytestSessionReference[];
    readonly createdAt: string | null;
    readonly status: PlaytestRunStatus["status"] | null;
}

export interface PlaytestAnalystReviewReceipt {
    readonly episodeId: string;
    readonly reviewId: string;
    readonly status: PlaytestDiscoverySessionReview["status"];
}

export interface PlaytestAnalystReviewRun {
    readonly analysisId: string;
    readonly workspaceId: string;
    readonly analysisKind: "discovery";
    readonly status: "running" | "completed" | "partial" | "failed";
    readonly createdAt: string;
    readonly finishedAt: string | null;
    readonly requestedEpisodeIds: readonly string[];
    readonly packets: readonly {
        readonly episodeId: string;
        readonly batchId: string;
        readonly packetId: string;
    }[];
    readonly receipts: readonly PlaytestAnalystDispatchReceipt[];
    readonly budget: readonly PlaytestAnalystReviewBudget[];
    readonly reviews: readonly PlaytestAnalystReviewReceipt[];
    readonly error: string | null;
}

export interface PlaytestAnalystReviewStatus {
    readonly runs: readonly PlaytestAnalystReviewRun[];
}

export interface PlaytestAnalystPacketReference {
    readonly episodeId: string;
    readonly batchId: string;
    readonly packetId: string;
}

type AnalystDispatchReceiptReason =
    | "critique-budget-exhausted"
    | "measurement-version-differs"
    | "packet-unavailable"
    | "review-already-running"
    | "review-already-submitted"
    | "run-not-terminal";

export interface PlaytestAnalystDispatchReceipt {
    readonly episodeId: string;
    readonly batchId: string | null;
    readonly reason: AnalystDispatchReceiptReason;
    /**
  Named, not a fabricated packet: why this session started no review.
  */
    readonly detail: string;
}

export interface PlaytestAnalystDispatchPacket {
    readonly episodeId: string;
    readonly batchId: string;
    readonly packet: PlaytestDiscoveryEvidencePacket;
    readonly artifact: PlaytestArtifactReference;
}

/**
Per-batch critique headroom, so a dispatch cannot quietly overspend.
*/
export interface PlaytestAnalystReviewBudget {
    readonly batchId: string;
    readonly reviewCap: number;
    readonly actualCritiques: number;
    readonly reserved: number;
    readonly requested: number;
    readonly remaining: number;
}

export interface PlaytestAnalystReviewDispatch<TPacket = PlaytestAnalystDispatchPacket> {
    dispatchAnalystReview(
        session: PlaytestMcpSession,
        workspaceId: string,
        episodeIds: readonly string[]
    ): Promise<{
        readonly run: PlaytestAnalystReviewRun | null;
        readonly packets: readonly TPacket[];
        readonly receipts: readonly PlaytestAnalystDispatchReceipt[];
        readonly budget: readonly PlaytestAnalystReviewBudget[];
    }>;
    listAnalystReviewRuns(session: PlaytestMcpSession, workspaceId: string): Promise<PlaytestAnalystReviewStatus>;
}

export type PlaytestAnalystReviewDispatchPacket = PlaytestAnalystDispatchPacket | PlaytestAnalystPacketReference;

export interface PlaytestAnalystProcessLauncher {
    (input: PlaytestAnalystProcessInput): PlaytestAnalystProcess;
}

/**
Shared Runtime-owned run/cancellation surface. The Control API hosts the
process singleton; the stdio MCP facade calls it through the scoped,
loopback-only Control API client instead of creating a second run registry.
*/
export type PlaytestRunCapabilities = ControlApiPlaytestingCapabilitiesResponse;

export interface PlaytestRunControl {
    getCapabilities(session: PlaytestMcpSession, workspaceId: string): Promise<PlaytestRunCapabilities>;
    startRun(session: PlaytestMcpSession, request: PlaytestLaunchRequest): Promise<PlaytestRunStartReceipt>;
    lookupRunByRequest(session: PlaytestRunControlActor, workspaceId: string, requestId: string): Promise<PlaytestRunRequestLookup>;
    listActiveRuns(
        session: PlaytestRunControlActor,
        workspaceId: string
    ): readonly PlaytestActiveRunSummary[] | Promise<readonly PlaytestActiveRunSummary[]>;
    cancelRun(
        session: PlaytestRunControlActor,
        workspaceId: string,
        batchId: string
    ): PlaytestRunCancellationResult | Promise<PlaytestRunCancellationResult>;
    waitForRun(
        session: PlaytestRunControlActor,
        workspaceId: string,
        batchId: string,
        waitMs: number,
        signal?: AbortSignal
    ): Promise<PlaytestRunStatus>;
}

/**
Process owner lifecycle used by Runtime shutdown; MCP clients do not implement it.
*/
export interface PlaytestRunOwner extends PlaytestRunControl, PlaytestAnalystReviewDispatch {
    shutdown(): Promise<void>;
}

export interface PlaytestingRepositoryOps extends PlaytestingReadRepository, Pick<PlaytestRepository, "listEpisodes"> {
    getBatch(workspaceId: string, batchId: string): Promise<PlaytestBatch | null>;
    insertBatch(batch: PlaytestBatch): Promise<void>;
    insertEpisode(episode: PlaytestEpisode): Promise<void>;
    insertFinding(workspaceId: string, finding: PlaytestFinding): Promise<void>;
    getFinding(workspaceId: string, findingId: string): Promise<PlaytestFinding | null>;
    /**
  Latest revision of the finding with this workspace+identity fingerprint, or null.
  */
    getLatestFindingByFingerprint(workspaceId: string, fingerprint: string): Promise<PlaytestFinding | null>;
    getLatestDiscoveryReviewForEpisode(workspaceId: string, episodeId: string): Promise<PlaytestDiscoverySessionReview | null>;
    insertDiscoveryReview(review: PlaytestDiscoverySessionReview): Promise<void>;
}

export interface PlaytestRunControlOptions {
    /**
  The workspace's artifact store. A launch names how long the evidence it
  writes is kept; a reader does not.
  */
    readonly artifactStoreForWorkspace: (workspaceId: string, retentionMs?: number) => PlaytestArtifactStore;
    readonly playtestRepository?: PlaytestingRepositoryOps | undefined;
    /**
  Durable Data owner; required at launch, omitted only for read-only test owners.
  */
    readonly launchIntentRepository?: PlaytestLaunchIntentRepository | undefined;
    readonly grantRepository?: Pick<WorkspacePlaytestingGrantRepository, "read"> | undefined;
    /**
  Overridable for tests; defaults to the real canonical workspace catalog.
  */
    readonly readWorkspaceCatalog?: () => WorkspaceCatalogRead;
    readonly launchAnalystProcess?: PlaytestAnalystProcessLauncher;
    /**
  Opens the browser for one episode; overridable so episodes are testable
  without Chromium.
  */
    readonly openVisualDriver?: PlaytestVisualDriverOpener;
    /**
  Dispatches the `playtester` agent for one episode. Without one, no episode
  can be played and launches are refused as the capabilities say.
  */
    readonly player?: PlaytestPlayerLauncher | undefined;
    /**
  Builds and starts a game from a workspace snapshot. Its `recover()` runs
  when the run owner is created.
  */
    readonly gameSandbox?: Pick<GameSessionSandbox, "availability" | "recover" | "open">;
    /**
  Where an episode's tools are published for its player's MCP server.
  */
    readonly episodeTools?: PlaytestEpisodeToolRegistry;
    /**
  Overridable for tests; defaults to the installed browser.
  */
    readonly isVisualDriverAvailable?: () => boolean;
}

/**
Roles that may start and cancel a run. The player is not one: Runtime
dispatches it, and it reaches nothing but its own episode's tools.
*/
const RUNNER_ROLES = new Set(["root", "orchestrator", "operator"]);
export const REVIEWER_ROLE = "playtest-analyst" as const;
export const RUN_STATUS_READER_ROLES = new Set([...RUNNER_ROLES, REVIEWER_ROLE, "validator", "control-viewer"]);
const ANALYSIS_READER_ROLES = new Set([REVIEWER_ROLE, "root", "orchestrator", "validator", "operator"]);
export const PLAYTEST_OWNER_ROLES = new Set(["root", "operator"]);
const ANALYST_STATUS_READER_ROLES = new Set([...ANALYSIS_READER_ROLES, "control-viewer"]);
const RUN_SHUTDOWN_GRACE_MS = 2000;
const MAX_ACTIVE_ANALYST_RUNS = 4;
const MAX_RETAINED_ANALYST_RUNS = 64;
const ANALYST_REVIEW_RUN_COLLATOR = new Intl.Collator();
const PLAYTEST_INFRASTRUCTURE_FAILURE_STATE = "infrastructure-failed" as const;
const PLAYTEST_BUDGET_TRUNCATED_STATE = "budget-truncated" as const;
const PLAYTEST_AUTONOMOUS_VISUAL_MODE = "autonomous-visual" as const;
export const PLAYTEST_REPLAY_SEGMENT_KIND = "replay-segment" as const;
const PLAYTEST_FROZEN_VISUAL_INVENTORY_STATUS = "frozen-visual" as const;
const PLAYTEST_NOT_APPLICABLE = "not-applicable" as const;
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const SAFE_SESSION_VALUE_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/u;
const PLAYTEST_BATCH_ID_PREFIX_PATTERN = /^batch-/u;

async function readPersistedAnalystReviews(
    repository: PlaytestingRepositoryOps,
    run: PlaytestAnalystReviewRun
): Promise<readonly PlaytestAnalystReviewReceipt[]> {
    const reviews = await Promise.all(
        run.packets.map(async (packet) => {
            const review = await repository.getLatestDiscoveryReviewForEpisode(run.workspaceId, packet.episodeId);
            return review?.evidencePacket.packetId === packet.packetId
                ? {
                      episodeId: packet.episodeId,
                      reviewId: review.reviewId,
                      status: review.status
                  }
                : null;
        })
    );
    return reviews.filter((review): review is PlaytestAnalystReviewReceipt => review !== null);
}

function analystReviewRunStatus(input: {
    readonly run: PlaytestAnalystReviewRun;
    readonly result: PlaytestAnalystProcessResult;
    readonly reviews: readonly PlaytestAnalystReviewReceipt[];
    readonly reviewReadFailed: boolean;
}): PlaytestAnalystReviewRun["status"] {
    if (
        !input.reviewReadFailed &&
        input.reviews.length === input.run.packets.length &&
        input.result.exitCode === 0 &&
        !input.result.launchFailed &&
        !input.result.timedOut
    ) {
        return "completed";
    }
    return input.reviews.length > 0 ? "partial" : "failed";
}

/**
The analyst's own words, bounded, so a failure report can name the cause.
*/
function boundedAnalystDiagnostic(diagnostic: string): string {
    const collapsed = diagnostic.replaceAll(/\s+/gu, " ").trim();
    return collapsed.length > 600 ? `${collapsed.slice(0, 600)}…` : collapsed;
}

function analystReviewRunError(input: {
    readonly status: PlaytestAnalystReviewRun["status"];
    readonly run: PlaytestAnalystReviewRun;
    readonly result: PlaytestAnalystProcessResult;
    readonly reviews: readonly PlaytestAnalystReviewReceipt[];
    readonly reviewReadFailed: boolean;
}): string | null {
    if (input.status === "completed") return null;
    if (input.reviewReadFailed) {
        return "Runtime could not verify the persisted analyst reviews.";
    }
    if (input.result.timedOut) {
        return "The analyst review exceeded its Runtime time limit.";
    }
    if (input.result.launchFailed) {
        return "The Runtime could not start the analyst process.";
    }
    if (input.result.exitCode !== 0) {
        const diagnostic = input.result.diagnostic?.trim();
        return `The analyst process ended without completing all reviews (exit ${String(input.result.exitCode)}${input.result.signal ? `, ${input.result.signal}` : ""}).${diagnostic ? ` The analyst reported: ${boundedAnalystDiagnostic(diagnostic)}` : ""}`;
    }
    const diagnostic = input.result.diagnostic?.trim();
    return `The analyst submitted ${String(input.reviews.length)} of ${String(input.run.packets.length)} selected reviews.${diagnostic ? ` The analyst reported: ${boundedAnalystDiagnostic(diagnostic)}` : ""}`;
}

/**
Why a live run is cancelled: someone asked for it, or its grant is gone.
*/
type LiveCancellationReason = Extract<PlaytestBatchCancellationReason, "cancelled" | "approval-revoked">;

interface ActivePlaytestRun {
    readonly batchId: string;
    readonly workspaceId: string;
    readonly buildSha: string;
    readonly assignmentCount: number;
    readonly assignmentIds: readonly string[];
    readonly sessions: readonly PlaytestSessionReference[];
    readonly reservedWorkers: number;
    readonly manifestHash: string;
    readonly createdAt: string;
    readonly outcomes: Map<string, PlaytestRunAssignmentOutcome>;
    readonly controller: AbortController;
    phase: "running" | "persisting";
    reason: LiveCancellationReason | null;
    readonly completion: Promise<PlaytestRunStatus>;
    readonly resolveCompletion: (status: PlaytestRunStatus) => void;
}

type OnRunRegistered = (run: ActivePlaytestRun) => void;

interface ActiveAnalystReviewRun {
    readonly process: PlaytestAnalystProcess;
}

type RunCancellationReason = PlaytestBatchCancellationReason;

export function assertPlaytestToolRole(role: string, allowedRoles: ReadonlySet<string>, toolName: string): void {
    if (!allowedRoles.has(role)) {
        throw new PlaytestMcpAuthorizationError(toolName + " is not available to the trusted session role.");
    }
}

function assertSessionIdentity(session: PlaytestRunControlActor): void {
    if (
        !WORKSPACE_ID_PATTERN.test(session.workspaceId) ||
        !SAFE_SESSION_VALUE_PATTERN.test(session.role) ||
        !SAFE_SESSION_VALUE_PATTERN.test(session.actor) ||
        (session.taskId !== undefined && !SAFE_SESSION_VALUE_PATTERN.test(session.taskId)) ||
        (session.runId !== undefined && !SAFE_SESSION_VALUE_PATTERN.test(session.runId)) ||
        (session.analysisId !== undefined && !SAFE_SESSION_VALUE_PATTERN.test(session.analysisId))
    ) {
        throw new PlaytestMcpAuthorizationError("The trusted playtesting session identity is invalid.");
    }
}

export function authorizeWorkspace(requestedWorkspaceId: string | undefined, session: PlaytestRunControlActor): string {
    assertSessionIdentity(session);
    if (requestedWorkspaceId && requestedWorkspaceId !== session.workspaceId) {
        if (!["root", "orchestrator", "operator"].includes(session.role)) {
            throw new PlaytestMcpAuthorizationError(
                'Cross-workspace playtest operation is not permitted (requested: "' +
                    requestedWorkspaceId +
                    '", session: "' +
                    session.workspaceId +
                    '").'
            );
        }
        return requestedWorkspaceId;
    }
    return session.workspaceId;
}

/**
Confirm the workspace is a real, operator-enabled entry in the canonical catalog.
*/
function assertCanonicalWorkspaceEnabled(
    workspaceId: string,
    readWorkspaceCatalog: () => WorkspaceCatalogRead
): WorkspaceCatalogRead["workspaces"][number] {
    const catalog = readWorkspaceCatalog();
    if (catalog.status !== "valid") {
        throw new PlaytestMcpUnavailableError("The canonical workspace catalog is unavailable.");
    }
    const entry = catalog.workspaces.find((workspace) => workspace.id === workspaceId);
    if (!entry || !entry.enabled) {
        throw new PlaytestMcpAuthorizationError('Workspace "' + workspaceId + '" is not an enabled canonical workspace.');
    }
    return entry;
}

function assertRunStatusReader(session: PlaytestRunControlActor): void {
    assertSessionIdentity(session);
    if (!RUN_STATUS_READER_ROLES.has(session.role)) {
        throw new PlaytestMcpAuthorizationError("Run status is not available to this playtesting role.");
    }
}

function authorizeExistingRunWorkspace(
    session: PlaytestRunControlActor,
    workspaceId: string,
    readWorkspaceCatalog: () => WorkspaceCatalogRead
): string {
    const authorizedWorkspaceId = authorizeWorkspace(workspaceId, session);
    const catalog = readWorkspaceCatalog();
    if (catalog.status !== "valid") {
        throw new PlaytestMcpUnavailableError("The canonical workspace catalog is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === authorizedWorkspaceId);
    if (!workspace) {
        throw new PlaytestMcpAuthorizationError("The requested workspace is not in the canonical catalog.");
    }
    assertSessionWorkspaceRole(session, workspace);
    return authorizedWorkspaceId;
}

function assertSessionWorkspaceRole(session: PlaytestRunControlActor, workspace: WorkspaceCatalogRead["workspaces"][number]): void {
    if (["operator", "root", "orchestrator", "control-viewer"].includes(session.role)) return;
    if (workspace.agentRoles !== null && !workspace.agentRoles.includes(session.role)) {
        throw new PlaytestMcpAuthorizationError("The trusted session role is not enabled for this workspace.");
    }
}

/**
The Runtime's own version.

The Runtime package manifest owns the version it reports; a tree whose
package manifest declares no version takes the repository root's version.
*/
function currentRuntimeVersion(): string {
    const sourceRoot = resolveRuntimeSourceRoot(import.meta.dirname);
    for (const manifestPath of [resolveRuntimePackageManifest(import.meta.dirname), path.join(sourceRoot, "package.json")]) {
        try {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };
            if (typeof manifest.version === "string" && manifest.version.length > 0) return manifest.version;
        } catch {
            // The next manifest is the next answer.
        }
    }
    return "unknown";
}

export const RUNTIME_VERSION = currentRuntimeVersion();

function didCancelActiveRun(run: ActivePlaytestRun, reason: LiveCancellationReason = "cancelled"): boolean {
    if (run.phase !== "running" || run.reason !== null) return false;
    run.reason = reason;
    run.controller.abort(reason);
    return true;
}

function persistedEpisodesForBatch(repository: PlaytestingRepositoryOps, batch: PlaytestBatch): Promise<readonly PlaytestEpisode[]> {
    const readPage = async (
        cursor: string | undefined,
        episodes: readonly PlaytestEpisode[],
        seenCursors: ReadonlySet<string>
    ): Promise<readonly PlaytestEpisode[]> => {
        const page = await repository.listEpisodes(
            { workspaceId: batch.workspaceId, batchId: batch.batchId },
            { limit: 500, ...(cursor && { cursor }) }
        );
        const nextCursor = page.nextCursor ?? undefined;
        if (!nextCursor) return [...episodes, ...page.rows];
        if (seenCursors.has(nextCursor)) {
            throw new PlaytestMcpUnavailableError("Playtest Data returned a repeated cursor while restoring batch status.");
        }
        const nextSeenCursors = new Set(seenCursors);
        nextSeenCursors.add(nextCursor);
        return readPage(nextCursor, [...episodes, ...page.rows], nextSeenCursors);
    };
    return readPage(undefined, [], new Set());
}

function playerDebriefForInterruptedVisualEpisode(report: PlaytestPlayerDebrief): PlaytestPlayerDebrief {
    if (report.status === "partial") {
        return { ...report, reason: "episode-interrupted" };
    }
    if (report.status === "unavailable") return report;
    return {
        schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
        status: "unavailable",
        reason: "interrupted-before-checkpoint"
    };
}

function recoveredVisualAssignmentOutcome(
    assignment: PlaytestVisualBatchAssignment,
    episode: PlaytestEpisode | null,
    isCancellationRequested: boolean
): PlaytestRunAssignmentOutcome {
    if (!episode) {
        return {
            assignmentId: assignment.assignmentId,
            state: isCancellationRequested ? "cancelled" : PLAYTEST_INFRASTRUCTURE_FAILURE_STATE,
            episodeId: null,
            started: false,
            eligible: false,
            gameOutcome: null
        };
    }
    const state: PlaytestAssignmentTerminalState =
        episode.status === "completed"
            ? "completed"
            : episode.status === "crashed"
              ? "crashed"
              : episode.status === "cancelled"
                ? "cancelled"
                : episode.status === PLAYTEST_BUDGET_TRUNCATED_STATE
                  ? PLAYTEST_BUDGET_TRUNCATED_STATE
                  : PLAYTEST_INFRASTRUCTURE_FAILURE_STATE;
    return {
        assignmentId: assignment.assignmentId,
        state,
        episodeId: episode.episodeId,
        started: episode.startedAt !== null,
        eligible: false,
        gameOutcome: episode.outcome
    };
}

function interruptedRunError(): NonNullable<PlaytestRunStatus["error"]> {
    return {
        code: "playtest_run_interrupted",
        category: "execution",
        retryable: false,
        message:
            "The Runtime ended without persisting a terminal visual batch state; any captured checkpoints remain explicitly partial or unavailable."
    };
}

async function recoverInterruptedVisualBatch(input: {
    readonly repository: PlaytestingRepositoryOps;
    readonly batch: PlaytestBatch;
    readonly episodes: readonly PlaytestEpisode[];
}): Promise<PlaytestRunStatus> {
    const { repository, batch } = input;
    const isCancellationRequested = batch.cancellationReason !== null;
    const episodeByAssignment = new Map(
        input.episodes.filter((episode) => episode.assignmentId !== null).map((episode) => [episode.assignmentId!, episode])
    );
    const completedAt = new Date().toISOString();

    const assignments = batch.assignmentInventory.manifest.assignments;
    const recoveredEpisodes = await mapConcurrentOrdered(assignments, 4, async (assignment) => {
        const episode = episodeByAssignment.get(assignment.assignmentId);
        if (!episode || (episode.status !== "assigned" && episode.status !== "started")) {
            return null;
        }
        const recoveredEpisode: PlaytestEpisode = {
            ...episode,
            revision: episode.revision + 1,
            status: isCancellationRequested ? "cancelled" : PLAYTEST_INFRASTRUCTURE_FAILURE_STATE,
            termination: {
                reason: isCancellationRequested ? "cancelled" : "runtime-failure",
                step: episode.stepCount === 0 ? null : episode.stepCount - 1
            },
            completionCounts: visualCompletionCounts(
                isCancellationRequested ? "cancelled" : PLAYTEST_INFRASTRUCTURE_FAILURE_STATE,
                episode.startedAt !== null
            ),
            completedAt,
            completeness: episode.stepCount === 0 ? "unknown" : "partial",
            missingReasons: [
                ...new Set<PlaytestMissingReason>([
                    ...episode.missingReasons,
                    isCancellationRequested ? "cancelled" : PLAYTEST_INFRASTRUCTURE_FAILURE_STATE
                ])
            ],
            playerDebrief: playerDebriefForInterruptedVisualEpisode(episode.playerDebrief)
        };
        await repository.insertEpisode(recoveredEpisode);
        return recoveredEpisode;
    });
    for (const [index, recoveredEpisode] of recoveredEpisodes.entries()) {
        if (recoveredEpisode !== null) {
            episodeByAssignment.set(assignments[index]!.assignmentId, recoveredEpisode);
        }
    }

    const outcomes = batch.assignmentInventory.manifest.assignments.map((assignment) =>
        recoveredVisualAssignmentOutcome(assignment, episodeByAssignment.get(assignment.assignmentId) ?? null, isCancellationRequested)
    );
    const counts = playtestBatchCountsFromAssignments({
        assignmentCount: batch.budget.assignedEpisodes,
        outcomes,
        reviewed: 0
    });
    const recovered: PlaytestBatch = {
        ...batch,
        revision: batch.revision + 1,
        status: playtestBatchTerminalState({
            assignmentCount: batch.budget.assignedEpisodes,
            outcomes,
            cancelled: isCancellationRequested,
            aborted: !isCancellationRequested
        }),
        counts,
        unobservedAssignments: unobservedAssignmentOutcomes(outcomes),
        failureReason: isCancellationRequested ? null : "nonterminal-batch-recovered",
        completedAt
    };
    await repository.insertBatch(recovered);
    return {
        batchId: recovered.batchId,
        status: isCancellationRequested ? "cancelled" : "failed",
        cancellationReason: recovered.cancellationReason,
        result: batchRunResult(recovered, outcomes, counts),
        error: isCancellationRequested ? null : interruptedRunError()
    };
}

function batchRunResult(batch: PlaytestBatch, outcomes: readonly PlaytestRunAssignmentOutcome[], counts: PlaytestCompletionCounts): unknown {
    return {
        batchId: batch.batchId,
        assignmentCount: batch.budget.assignedEpisodes,
        manifestHash: batch.assignmentInventory.manifest.contentHash,
        concurrency: null,
        outcomes,
        counts,
        cancellation: batch.cancellationReason
    };
}

async function recoverPersistedRunStatus(repository: PlaytestingRepositoryOps, batch: PlaytestBatch): Promise<PlaytestRunStatus> {
    const episodes = await persistedEpisodesForBatch(repository, batch);
    if (batch.status === "running" || batch.status === "queued") {
        return recoverInterruptedVisualBatch({ repository, batch, episodes });
    }
    const episodeByAssignment = new Map(episodes.filter((ep) => ep.assignmentId !== null).map((ep) => [ep.assignmentId!, ep]));
    const outcomes = batch.assignmentInventory.manifest.assignments.map((assignment) =>
        recoveredVisualAssignmentOutcome(assignment, episodeByAssignment.get(assignment.assignmentId) ?? null, batch.status === "cancelled")
    );
    const status = ["cancelled", "completed", "truncated"].includes(batch.status) ? batch.status : "failed";
    return {
        batchId: batch.batchId,
        status,
        cancellationReason: batch.cancellationReason,
        result: batchRunResult(batch, outcomes, batch.counts),
        error: batch.failureReason === "nonterminal-batch-recovered" ? interruptedRunError() : null
    };
}

function readStoredRunStatus(
    repository: PlaytestingRepositoryOps,
    workspaceId: string,
    batchId: string,
    assignmentQueue: KeyedSerialQueue
): Promise<PlaytestRunStatus> {
    return assignmentQueue("batch-status\0" + workspaceId + "\0" + batchId, async () => {
        const batch = await repository.getBatch(workspaceId, batchId);
        if (!batch) {
            throw new PlaytestMcpValidationError("No run with that identifier exists in the authorized workspace.");
        }
        if (batch.workspaceId !== workspaceId) {
            throw new PlaytestMcpAuthorizationError("The run is not owned by the authorized workspace.");
        }
        return recoverPersistedRunStatus(repository, batch);
    });
}

function markRunPersisting(run: ActivePlaytestRun): void {
    run.phase = "persisting";
}

function compareAssignmentIds(left: PlaytestRunAssignmentOutcome, right: PlaytestRunAssignmentOutcome): number {
    if (left.assignmentId < right.assignmentId) return -1;
    if (left.assignmentId > right.assignmentId) return 1;
    return 0;
}

function activeRunProgress(run: ActivePlaytestRun): {
    readonly batchId: string;
    readonly assignmentCount: number;
    readonly manifestHash: string;
    readonly concurrency: number;
    readonly outcomes: readonly PlaytestRunAssignmentOutcome[];
    readonly counts: PlaytestCompletionCounts;
    readonly cancellation: RunCancellationReason | null;
} {
    const outcomes = run.outcomes.values().toArray().sort(compareAssignmentIds);
    return {
        batchId: run.batchId,
        assignmentCount: run.assignmentCount,
        manifestHash: run.manifestHash,
        concurrency: run.reservedWorkers,
        outcomes,
        counts: playtestBatchCountsFromAssignments({
            assignmentCount: run.assignmentCount,
            outcomes,
            reviewed: 0
        }),
        cancellation: run.reason
    };
}

/**
The single owner read of one live run. Both the workspace-scoped active-run
list and the single-batch status route project through this, so a Console
watching many batches and one watching one batch cannot disagree.
*/
function activeRunStatus(run: ActivePlaytestRun): PlaytestRunStatus {
    return {
        batchId: run.batchId,
        status: run.phase,
        cancellationReason: run.reason,
        result: activeRunProgress(run),
        error: null
    };
}

const LAUNCH_INTENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const LAUNCH_INTENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

function launchIntentHash(request: PlaytestLaunchRequest): string {
    const { requestId: _requestId, ...immutablePayload } = request;
    return createHash("sha256").update(canonicalPlaytestJson(immutablePayload)).digest("hex");
}

function batchAssignmentIds(batch: PlaytestBatch): readonly string[] {
    return batch.assignmentInventory.manifest.assignments.map((assignment) => assignment.assignmentId);
}

function sessionReferencesForAssignments(batchId: string, assignmentIds: readonly string[]): readonly PlaytestSessionReference[] {
    return assignmentIds.map((assignmentId) => ({ assignmentId, episodeId: playtestVisualEpisodeRecordId(batchId, assignmentId) }));
}

function startReceiptForRegisteredRun(run: ActivePlaytestRun, status: PlaytestRunStatus["status"] = run.phase): PlaytestRunStartReceipt {
    return {
        batchId: run.batchId,
        assignmentCount: run.assignmentCount,
        assignmentIds: run.assignmentIds,
        sessions: run.sessions,
        createdAt: run.createdAt,
        status
    };
}

async function startReceiptForPersistedBatch(input: {
    readonly repository: PlaytestingRepositoryOps;
    readonly workspaceId: string;
    readonly batch: PlaytestBatch;
    readonly activeRun: ActivePlaytestRun | undefined;
    readonly assignmentQueue: KeyedSerialQueue;
}): Promise<PlaytestRunStartReceipt> {
    const assignmentIds = batchAssignmentIds(input.batch);
    const sessions = sessionReferencesForAssignments(input.batch.batchId, assignmentIds);
    if (
        input.batch.workspaceId !== input.workspaceId ||
        assignmentIds.length !== input.batch.budget.assignedEpisodes ||
        sessions.length !== assignmentIds.length
    ) {
        throw new PlaytestMcpUnavailableError("The persisted launch receipt does not match its frozen batch.");
    }
    const status = input.activeRun
        ? activeRunStatus(input.activeRun)
        : await readStoredRunStatus(input.repository, input.workspaceId, input.batch.batchId, input.assignmentQueue);
    return {
        batchId: input.batch.batchId,
        assignmentCount: input.batch.budget.assignedEpisodes,
        assignmentIds,
        sessions,
        createdAt: input.batch.createdAt,
        status: status.status
    };
}

/**
The receipt a repeated launch request already has.

A launch intent records the immutable payload a requestId was bound to, so
a repeat of that requestId either resumes the run it started or reports the
conflict that stopped it. A requestId with no intent yet has no receipt,
and the caller starts the run the request asked for.
*/
async function priorLaunchReceiptForRequest(input: {
    readonly repository: PlaytestingRepositoryOps;
    readonly intentRepository: PlaytestLaunchIntentRepository;
    readonly activeRuns: Map<string, ActivePlaytestRun>;
    readonly assignmentQueue: KeyedSerialQueue;
    readonly targetWorkspaceId: string;
    readonly session: PlaytestMcpSession;
    readonly parsed: PlaytestLaunchRequest;
}): Promise<PlaytestRunStartReceipt | null> {
    const expectedHash = launchIntentHash(input.parsed);
    const priorIntent = await input.intentRepository.getLaunchIntent(input.targetWorkspaceId, input.session.actor, input.parsed.requestId);
    if (!priorIntent) return null;
    if (
        priorIntent.workspaceId !== input.targetWorkspaceId ||
        priorIntent.actorId !== input.session.actor ||
        priorIntent.requestId !== input.parsed.requestId
    ) {
        throw new PlaytestMcpUnavailableError("Launch-intent storage returned a mismatched identity.");
    }
    if (priorIntent.expiresAt !== "" && Date.parse(priorIntent.expiresAt) <= Date.now()) {
        throw new PlaytestMcpConflictError("This requestId has expired. Check its recovery receipt before starting a new attempt.");
    }
    if (priorIntent.launchIntentHash !== expectedHash) {
        throw new PlaytestMcpConflictError(
            "This requestId is already bound to a different immutable launch payload. Recover that request or choose a new requestId after reviewing the result."
        );
    }
    const livePriorRun = input.activeRuns.get(priorIntent.batchId);
    if (livePriorRun) return startReceiptForRegisteredRun(livePriorRun);
    const priorBatch = await input.repository.getBatch(input.targetWorkspaceId, priorIntent.batchId);
    if (!priorBatch) return null;
    if (priorBatch.budget.assignedEpisodes !== priorIntent.assignmentCount) {
        throw new PlaytestMcpUnavailableError("The persisted launch receipt does not match its frozen batch.");
    }
    return startReceiptForPersistedBatch({
        repository: input.repository,
        workspaceId: input.targetWorkspaceId,
        batch: priorBatch,
        activeRun: input.activeRuns.get(priorBatch.batchId),
        assignmentQueue: input.assignmentQueue
    });
}

/**
Keep the live response projection out of the durable batch schema.
*/
function unobservedAssignmentOutcomes(outcomes: readonly PlaytestRunAssignmentOutcome[]): readonly PlaytestAssignmentOutcome[] {
    return outcomes
        .filter((outcome) => outcome.episodeId === null)
        .map(({ assignmentId, episodeId, state, started, eligible }) => ({
            assignmentId,
            episodeId,
            state,
            started,
            eligible
        }));
}

/**
How often a live run reads its grant again. Every input is checked on its
own; this only bounds how long a run goes on waiting for the player model
after a revocation.
*/
const GRANT_POLL_INTERVAL_MS = 1000;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
interface AdmittedLaunch {
    readonly grant: WorkspacePlaytestingGrant;
    readonly source: { readonly kind: "url"; readonly entryUrl: string } | { readonly kind: "commit" | "working-tree"; readonly checkout: string };
}

/**
Admit a launch against the capabilities published to the same caller, or say
why not. Nothing is lowered or substituted: a request above its grant is
refused.
*/
function admitLaunch(
    session: PlaytestMcpSession,
    request: PlaytestLaunchRequest,
    capabilities: PlaytestRunCapabilities,
    checkout: string | undefined
): AdmittedLaunch {
    if (capabilities.grantStore === "unavailable") {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_grant_store_unavailable",
            "Runtime could not read this workspace's Playtesting grant."
        );
    }
    const { grant } = capabilities;
    if (grant === null) {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_grant_required",
            "This workspace has no Playtesting grant in force. An operator must approve one in Workspaces."
        );
    }
    if (request.capabilityRevision !== capabilities.capabilityRevision) {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_capability_revision_changed",
            "Playtesting capabilities changed since this launch was prepared. Read them again before launching."
        );
    }
    const raised = workspacePlaytestingLimitsAbove(request.limits, grant.limits);
    if (raised.length > 0) {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_limits_above_grant",
            "The launch asks for more than the Playtesting grant allows: " + raised.join(", ") + "."
        );
    }
    const sourceReadiness = capabilities.launchSources[request.launchSource.kind];
    if (request.launchSource.kind !== "url") {
        if (checkout === undefined || sourceReadiness.status !== "ready") {
            throw new PlaytestLaunchRefusedError(
                "autodev_control_playtesting_launch_source_unavailable",
                sourceReadiness.reasons[0]?.message ?? "Runtime cannot start this workspace's game from its checkout."
            );
        }
        return { grant, source: { kind: request.launchSource.kind, checkout } };
    }
    if (session.operatorAuthenticated !== true) {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_url_operator_required",
            "Only an operator signed in to the Console can play a game that is already served at a URL."
        );
    }
    if (!grant.allowRunningUrl) {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_url_not_granted",
            "This workspace's Playtesting grant does not permit playing a game that is already served at a URL."
        );
    }
    if (request.persona === "readme-informed-player") {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_persona_unavailable",
            "A README-informed player needs the README of the game's source, which a URL launch does not have."
        );
    }
    return { grant, source: { kind: "url", entryUrl: request.launchSource.url } };
}

interface ExecuteVisualBatchInput {
    readonly session: PlaytestMcpSession;
    readonly workspaceId: string;
    readonly grant: WorkspacePlaytestingGrant;
    readonly source: AdmittedLaunch["source"];
    readonly request: PlaytestLaunchRequest;
    readonly requestedBatchId: string;
    readonly createdAt: string;
    readonly artifacts: PlaytestArtifactStore;
    readonly repository: PlaytestingRepositoryOps;
    readonly grantRepository: Pick<WorkspacePlaytestingGrantRepository, "read">;
    readonly activeRuns: Map<string, ActivePlaytestRun>;
    readonly openVisualDriver: PlaytestVisualDriverOpener;
    readonly player: PlaytestPlayerLauncher;
    readonly gameSandbox: Pick<GameSessionSandbox, "open">;
    readonly episodeTools: PlaytestEpisodeToolRegistry;
    readonly onRegistered: OnRunRegistered;
    /**
  The episode a reproduction replays and the symptom it looks for; null for a
  playtest.
  */
    readonly reproduction: BatchReproduction | null;
}

interface BatchReproduction {
    readonly source: PlaytestEpisode;
    readonly symptom: PlaytestReproductionSymptom;
    readonly progress: () => PlaytestReplayProgress;
}

/**
The tool-call or wall-time budget of the episode ran out before the player
finished. The episode is budget-truncated; it did not crash.
*/
const USAGE_BUDGET = "usage-budget" as const;

/**
Map how an episode ended to the Core-owned termination reason and execution
state. Nothing here claims a game-verified outcome: the player's own debrief
is testimony, not a result Runtime observed.
*/
function agentEpisodeDisposition(
    exit: AgentEpisodeExit,
    cancellation: LiveCancellationReason
): {
    readonly status: PlaytestAssignmentTerminalState;
    readonly termination: PlaytestEpisode["termination"];
    readonly missingReason: PlaytestMissingReason | null;
} {
    switch (exit.kind) {
        case "finished":
        case "player-stopped": {
            // A player that stopped without a debrief, or concluded that the
            // game did not start, ended an episode that ran: its launch
            // receipt and timeline are the record.
            return { status: "completed", termination: { reason: "unknown", step: null }, missingReason: null };
        }
        case "cancelled": {
            return { status: "cancelled", termination: { reason: cancellation, step: null }, missingReason: "cancelled" };
        }
        case "tool-call-budget":
        case "wall-time": {
            return {
                status: PLAYTEST_BUDGET_TRUNCATED_STATE,
                termination: { reason: USAGE_BUDGET, step: null },
                missingReason: PLAYTEST_BUDGET_TRUNCATED_STATE
            };
        }
        case "player-failed": {
            return {
                status: PLAYTEST_INFRASTRUCTURE_FAILURE_STATE,
                termination: { reason: "runtime-failure", step: null },
                missingReason: PLAYTEST_INFRASTRUCTURE_FAILURE_STATE
            };
        }
        default: {
            const exhaustive: never = exit;
            throw new Error(`Unsupported episode exit: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
Typed, non-secret failure tag; never includes a raw error message.
*/
function episodeRuntimeFailureCode(error: unknown): string {
    if (error instanceof PlaytestVisualBrowserDriverError) {
        return "visual-driver:" + error.code;
    }
    if (error instanceof Error) return "error:" + error.constructor.name;
    return "unknown-runtime-failure";
}

/**
Report an episode that could not start or whose player could not run.

The episode record says only "infrastructure-failed"; without this line the
reason is invisible. The failure code is typed and the message is bounded.
*/
function reportEpisodeInfrastructureFailure(input: {
    readonly event: "game_session_open_failed" | "player_dispatch_failed";
    readonly batchId: string;
    readonly episodeId: string;
    readonly assignmentId: string;
    readonly error: unknown;
}): void {
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    writeErrorLine(
        JSON.stringify({
            schema: "autodev-playtest-runtime-event-v1",
            timestamp: new Date().toISOString(),
            event: input.event,
            batchId: input.batchId,
            episodeId: input.episodeId,
            assignmentId: input.assignmentId,
            failureCode: episodeRuntimeFailureCode(input.error),
            errorName: input.error instanceof Error ? input.error.name : "unknown-runtime-failure",
            message: message.slice(0, 300)
        })
    );
}

/**
Nine-field completion counters for exactly one episode.
*/
function visualCompletionCounts(status: PlaytestEpisodeState, isStarted: boolean): PlaytestCompletionCounts {
    return {
        assigned: 1,
        started: isStarted ? 1 : 0,
        completed: status === "completed" ? 1 : 0,
        crashed: status === "crashed" ? 1 : 0,
        infrastructureFailed: status === PLAYTEST_INFRASTRUCTURE_FAILURE_STATE ? 1 : 0,
        cancelled: status === "cancelled" ? 1 : 0,
        budgetTruncated: status === PLAYTEST_BUDGET_TRUNCATED_STATE ? 1 : 0,
        reviewed: 0,
        // No episode asserts a verified game-terminal outcome, so none counts
        // as eligible for a confirmed result.
        eligible: 0
    };
}

/**
The episode fields one persisted revision sets.
*/
interface EpisodeRevision {
    readonly status: PlaytestEpisodeState;
    readonly termination: PlaytestEpisode["termination"];
    readonly completionCounts: PlaytestCompletionCounts;
    readonly playerDebrief: PlaytestPlayerDebrief;
    readonly trace: PlaytestEvidenceLocator | null;
    readonly toolTimeline: PlaytestArtifactReference | null;
    readonly launchReceipt: PlaytestEpisode["launchReceipt"];
    readonly launchLogs: PlaytestEpisode["launchLogs"];
    readonly pageSignals: PlaytestEpisode["pageSignals"];
    readonly toolCounts: PlaytestEpisode["toolCounts"];
    readonly reproduction: PlaytestEpisode["reproduction"];
    readonly frames: readonly PlaytestEvidenceLocator[];
    readonly stepCount: number;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly completeness: "complete" | "partial" | "unknown";
    readonly missingReasons: readonly PlaytestMissingReason[];
    readonly simulationWallMs: number | null;
}

const PENDING_DEBRIEF: PlaytestPlayerDebrief = { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "pending", reason: "episode-in-progress" };
const INTERRUPTED_DEBRIEF: PlaytestPlayerDebrief = {
    schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    status: "unavailable",
    reason: "interrupted-before-checkpoint"
};

function unstartedRevision(
    status: PlaytestEpisodeState,
    termination: PlaytestEpisode["termination"],
    missing: PlaytestMissingReason | null
): EpisodeRevision {
    return {
        status,
        termination,
        completionCounts: visualCompletionCounts(status, false),
        playerDebrief: status === "assigned" ? PENDING_DEBRIEF : INTERRUPTED_DEBRIEF,
        trace: null,
        toolTimeline: null,
        launchReceipt: null,
        launchLogs: [],
        pageSignals: null,
        toolCounts: null,
        reproduction: null,
        frames: [],
        stepCount: 0,
        startedAt: null,
        completedAt: status === "assigned" ? null : new Date().toISOString(),
        completeness: "unknown",
        missingReasons: missing === null ? [] : [missing],
        simulationWallMs: null
    };
}

/**
Open the game session one episode plays, or say why there is none. A URL
source has no session: the game is already served.
*/
async function openEpisodeGame(input: {
    readonly source: AdmittedLaunch["source"];
    readonly sandbox: Pick<GameSessionSandbox, "open">;
    readonly grant: WorkspacePlaytestingGrant;
    readonly limits: PlaytestLaunchRequest["limits"];
    readonly signal: AbortSignal;
}): Promise<
    { readonly status: "url" } | { readonly status: "open"; readonly game: GameSession } | { readonly status: "failed"; readonly error: unknown }
> {
    if (input.source.kind === "url") return { status: "url" };
    let opened: OpenGameSessionResult;
    try {
        opened = await input.sandbox.open({
            workspace: input.source.checkout,
            source: input.source.kind,
            grant: input.grant,
            limits: input.limits,
            signal: input.signal
        });
    } catch (error) {
        return { status: "failed", error };
    }
    if (opened.status === "open") return { status: "open", game: opened.session };
    return { status: "failed", error: new Error(opened.reason) };
}

function isGrantInForce(repository: Pick<WorkspacePlaytestingGrantRepository, "read">, admitted: WorkspacePlaytestingGrant): boolean {
    try {
        const current = repository.read(admitted.workspaceId);
        return current?.revokedAt === null && current.grantId === admitted.grantId && current.revision === admitted.revision;
    } catch {
        return false;
    }
}

/**
What an episode that could not start means: nothing broke when the run was
already stopping.
*/
function episodeStartFailure(run: Pick<ActivePlaytestRun, "controller" | "reason">) {
    return run.controller.signal.aborted
        ? ({ state: "cancelled", reason: run.reason ?? "cancelled" } as const)
        : ({ state: PLAYTEST_INFRASTRUCTURE_FAILURE_STATE, reason: "runtime-failure" } as const);
}

/**
The execution provenance of an episode played from `source`. A snapshot's
commit is recorded, but not as verified: Runtime knows the checkout, not the
repository it belongs to.
*/
function episodeExecutionProvenance(source: AdmittedLaunch["source"], game: GameSession | null): PlaytestEpisode["executionProvenance"] {
    const snapshot = game?.snapshot.identity ?? null;
    return {
        mode: PLAYTEST_AUTONOMOUS_VISUAL_MODE,
        source:
            source.kind === "url"
                ? {
                      kind: "URL-only",
                      repository: null,
                      revision: null,
                      revisionConfidence: PLAYTEST_NOT_APPLICABLE,
                      checkoutState: PLAYTEST_NOT_APPLICABLE,
                      artifactFingerprint: null
                  }
                : {
                      kind: "repo-checkout",
                      repository: null,
                      revision: snapshot?.commit ?? null,
                      revisionConfidence: "unknown",
                      checkoutState: snapshot === null ? "unknown" : snapshot.dirty ? "dirty" : "clean",
                      artifactFingerprint: snapshot?.contentDigest ?? null
                  },
        observationSource: "browser-ui",
        actionSource: "browser-input"
    };
}

async function executeVisualBatch(input: ExecuteVisualBatchInput) {
    const batchId = input.requestedBatchId;
    const areasOfFocus = input.request.areasOfFocus?.trim() || null;
    const { limits } = input.request;
    const grantReference = { grantId: input.grant.grantId, revision: input.grant.revision };
    const launchSource = recordedPlaytestLaunchSource(
        input.source.kind === "url" ? { kind: "url", url: input.source.entryUrl } : { kind: input.source.kind }
    );
    const assignments: PlaytestVisualBatchAssignment[] = Array.from({ length: limits.episodeCount }, (_, index) => ({
        assignmentId: "vis-assign-" + batchId.replace(PLAYTEST_BATCH_ID_PREFIX_PATTERN, "").slice(0, 12) + "-" + String(index),
        ordinal: index,
        maxSteps: limits.inputsPerEpisode
    }));

    const manifestDraft: PlaytestAssignmentManifestDraft = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: PLAYTEST_AUTONOMOUS_VISUAL_MODE,
        batchId,
        workspaceId: input.workspaceId,
        launchSource,
        grant: grantReference,
        persona: input.request.persona,
        player: input.player.identity,
        areasOfFocus,
        limits,
        createdAt: input.createdAt,
        assignments
    };

    const contentHash = createHash("sha256").update(playtestAssignmentManifestHashInput(manifestDraft)).digest("hex");
    const manifest: PlaytestAssignmentManifest = {
        ...manifestDraft,
        contentHash
    };
    assertPlaytestAssignmentManifest(manifest);

    const initialBatch: PlaytestBatch = {
        schema: PLAYTESTS_BATCH_SCHEMA,
        batchId,
        revision: 1,
        workspaceId: input.workspaceId,
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        unobservedAssignments: [],
        status: "running",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned: assignments.length,
            started: 0,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        budget: {
            assignedEpisodes: assignments.length,
            maxStepsPerEpisode: limits.inputsPerEpisode,
            wallTimeMs: limits.wallTimeMs,
            critiqueBudget: 0,
            actualCritiques: 0
        },
        startedAt: input.createdAt,
        completedAt: null,
        createdAt: input.createdAt,
        provenance: {
            workspaceId: input.workspaceId,
            buildSha: null,
            generatedAt: input.createdAt,
            measurementVersion: PLAYTESTS_MEASUREMENT_VERSION
        },
        evaluationIds: [],
        spanIds: [],
        executionMode: PLAYTEST_AUTONOMOUS_VISUAL_MODE,
        buildSha: null,
        assignmentInventory: {
            status: PLAYTEST_FROZEN_VISUAL_INVENTORY_STATUS,
            manifest
        }
    };
    await input.repository.insertBatch(initialBatch);

    const controller = new AbortController();
    const { promise: completion, resolve: resolveCompletion } = Promise.withResolvers<PlaytestRunStatus>();
    const activeRun: ActivePlaytestRun = {
        batchId,
        workspaceId: input.workspaceId,
        buildSha: "",
        assignmentCount: assignments.length,
        assignmentIds: assignments.map((a) => a.assignmentId),
        sessions: sessionReferencesForAssignments(
            batchId,
            assignments.map((assignment) => assignment.assignmentId)
        ),
        reservedWorkers: 1,
        manifestHash: manifest.contentHash,
        createdAt: input.createdAt,
        outcomes: new Map(),
        controller,
        phase: "running",
        reason: null,
        completion,
        resolveCompletion
    };
    input.activeRuns.set(batchId, activeRun);
    input.onRegistered(activeRun);

    const isGrantLive = (): boolean => {
        if (isGrantInForce(input.grantRepository, input.grant)) return true;
        didCancelActiveRun(activeRun, "approval-revoked");
        return false;
    };
    const grantPoll = setInterval(isGrantLive, GRANT_POLL_INTERVAL_MS);
    grantPoll.unref();

    try {
        for (const assignment of assignments) {
            if (activeRun.reason !== null || !isGrantLive()) {
                activeRun.outcomes.set(assignment.assignmentId, {
                    assignmentId: assignment.assignmentId,
                    state: "cancelled",
                    episodeId: null,
                    started: false,
                    eligible: false,
                    gameOutcome: null
                });
                continue;
            }
            const episodeId = playtestVisualEpisodeRecordId(batchId, assignment.assignmentId);
            // eslint-disable-next-line no-await-in-loop -- the batch runs one episode at a time, so each episode's record lands in order.
            const outcome = await runBatchEpisode({
                input,
                activeRun,
                assignment,
                episodeId,
                launchSource,
                grantReference,
                areasOfFocus,
                isGrantLive
            });
            activeRun.outcomes.set(assignment.assignmentId, outcome);
        }

        markRunPersisting(activeRun);
        const finalCounts = playtestBatchCountsFromAssignments({
            assignmentCount: assignments.length,
            outcomes: activeRun.outcomes.values().toArray(),
            reviewed: 0
        });
        const terminalStatus = playtestBatchTerminalState({
            assignmentCount: assignments.length,
            outcomes: activeRun.outcomes.values().toArray(),
            cancelled: activeRun.reason !== null,
            aborted: false
        });
        const finalBatch: PlaytestBatch = {
            ...initialBatch,
            revision: 2,
            status: terminalStatus,
            cancellationReason: activeRun.reason,
            unobservedAssignments: unobservedAssignmentOutcomes(activeRun.outcomes.values().toArray()),
            completedAt: new Date().toISOString(),
            counts: finalCounts
        };
        await input.repository.insertBatch(finalBatch);
        return {
            ...activeRunProgress(activeRun),
            status: terminalStatus
        };
    } finally {
        clearInterval(grantPoll);
    }
}

/**
Play one assignment: open its game, dispatch its player, and persist the
episode's assigned, started and terminal revisions in that order.
*/
async function runBatchEpisode(context: {
    readonly input: ExecuteVisualBatchInput;
    readonly activeRun: ActivePlaytestRun;
    readonly assignment: PlaytestVisualBatchAssignment;
    readonly episodeId: string;
    readonly launchSource: PlaytestEpisode["launchSource"];
    readonly grantReference: NonNullable<PlaytestEpisode["grant"]>;
    readonly areasOfFocus: string | null;
    readonly isGrantLive: () => boolean;
}): Promise<PlaytestRunAssignmentOutcome> {
    const { input, activeRun, assignment, episodeId } = context;
    const player = input.player.identity;
    let revision = 1;
    let provenance = episodeExecutionProvenance(input.source, null);
    const persist = async (fields: EpisodeRevision): Promise<PlaytestEpisode> => {
        const episode: PlaytestEpisode = {
            schema: PLAYTESTS_EPISODE_SCHEMA,
            episodeId,
            revision,
            batchId: input.requestedBatchId,
            assignmentId: assignment.assignmentId,
            executionProvenance: provenance,
            launchSource: context.launchSource,
            grant: context.grantReference,
            persona: input.request.persona,
            launchReceipt: fields.launchReceipt,
            playerDebrief: fields.playerDebrief,
            identity: {
                workspaceId: input.workspaceId,
                repository: null,
                buildSha: null,
                gameBuild: null,
                player,
                modelId: null,
                modelRevision: null,
                observationSchemaHash: createHash("sha256").update(PLAYTEST_VISUAL_OBSERVATION_SCHEMA).digest("hex"),
                actionSchemaHash: player.toolSurfaceVersion,
                eventSchemaHash: createHash("sha256").update(PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA).digest("hex"),
                runtimeVersion: RUNTIME_VERSION,
                environmentHash: createHash("sha256")
                    .update(input.source.kind === "url" ? input.source.entryUrl : (provenance.source.artifactFingerprint ?? input.source.kind))
                    .digest("hex")
            },
            status: fields.status,
            termination: fields.termination,
            outcome: "unknown",
            completionCounts: fields.completionCounts,
            replayStatus: "unavailable",
            trace: fields.trace,
            toolTimeline: fields.toolTimeline,
            launchLogs: fields.launchLogs,
            pageSignals: fields.pageSignals,
            toolCounts: fields.toolCounts,
            reproduction: fields.reproduction,
            frames: fields.frames,
            stepCount: fields.stepCount,
            findingIds: [],
            assignedAt: input.createdAt,
            startedAt: fields.startedAt,
            completedAt: fields.completedAt,
            simulationWallMs: fields.simulationWallMs,
            logicalTicks: null,
            nativeDurationMs: null,
            completeness: fields.completeness,
            missingReasons: fields.missingReasons
        };
        revision += 1;
        await input.repository.insertEpisode(episode);
        return episode;
    };
    const failedToStart = async (
        event: "game_session_open_failed" | "player_dispatch_failed",
        error: unknown
    ): Promise<PlaytestRunAssignmentOutcome> => {
        const { state, reason } = episodeStartFailure(activeRun);
        if (state !== "cancelled")
            reportEpisodeInfrastructureFailure({ event, batchId: input.requestedBatchId, episodeId, assignmentId: assignment.assignmentId, error });
        const failed = await persist(unstartedRevision(state, { reason, step: null }, state));
        return { assignmentId: assignment.assignmentId, state, episodeId: failed.episodeId, started: false, eligible: false, gameOutcome: null };
    };

    await persist(unstartedRevision("assigned", { reason: "unknown", step: null }, null));
    // The episode's own signal ends its game session: on cancellation, on
    // revocation, and when the episode is over.
    const episodeEnd = new AbortController();
    const episodeSignal = AbortSignal.any([activeRun.controller.signal, episodeEnd.signal]);
    const opened = await openEpisodeGame({
        source: input.source,
        sandbox: input.gameSandbox,
        grant: input.grant,
        limits: input.request.limits,
        signal: episodeSignal
    });
    if (opened.status === "failed") return failedToStart("game_session_open_failed", opened.error);
    const game = opened.status === "open" ? opened.game : null;
    try {
        provenance = episodeExecutionProvenance(input.source, game);
        const startedAt = new Date().toISOString();
        const startedRevision = (launch: Pick<EpisodeRevision, "launchReceipt" | "launchLogs">): EpisodeRevision => ({
            ...unstartedRevision("started", { reason: "unknown", step: null }, null),
            completionCounts: visualCompletionCounts("started", true),
            playerDebrief: PENDING_DEBRIEF,
            completedAt: null,
            startedAt,
            simulationWallMs: 0,
            ...launch
        });
        await persist(startedRevision({ launchReceipt: null, launchLogs: [] }));
        // Watch shows the launch receipt while the episode plays: each launch
        // attempt and conclusion is persisted as a revision of the running
        // episode, in order, before the terminal revision.
        let launchRevisions = Promise.resolve();
        let launchRevisionFailure: unknown = null;
        const persistLaunchRevision = async (previous: Promise<void>, fields: EpisodeRevision): Promise<void> => {
            await previous;
            try {
                await persist(fields);
            } catch (error) {
                launchRevisionFailure ??= error;
            }
        };
        const stopWatchingLaunch =
            game?.onReceiptChanged(() => {
                const launch = episodeLaunchEvidence(game, input.artifacts, episodeId);
                launchRevisions = persistLaunchRevision(launchRevisions, startedRevision(launch));
            }) ?? (() => undefined);
        const settleLaunchRevisions = async (): Promise<void> => {
            stopWatchingLaunch();
            await launchRevisions;
            if (launchRevisionFailure !== null) throw launchRevisionFailure;
        };
        let result: AgentEpisodeResult;
        try {
            result = await runAgentEpisode({
                workspaceId: input.workspaceId,
                batchId: input.requestedBatchId,
                episodeId,
                persona: input.request.persona,
                areasOfFocus: context.areasOfFocus,
                grant: input.grant,
                limits: input.request.limits,
                source:
                    game === null ? { kind: "url", entryUrl: (input.source as { readonly entryUrl: string }).entryUrl } : { kind: "snapshot", game },
                isGrantLive: context.isGrantLive,
                signal: activeRun.controller.signal,
                artifacts: input.artifacts,
                openVisualDriver: input.openVisualDriver,
                registry: input.episodeTools,
                player: input.player
            });
        } catch (error) {
            await settleLaunchRevisions();
            return await failedToStart("player_dispatch_failed", error);
        }
        await settleLaunchRevisions();
        if (result.exit.kind === "player-failed") {
            reportEpisodeInfrastructureFailure({
                event: "player_dispatch_failed",
                batchId: input.requestedBatchId,
                episodeId,
                assignmentId: assignment.assignmentId,
                error: new Error(result.exit.diagnostic ?? "The player process ended before it played.")
            });
        }
        const trace =
            result.steps.length === 0 ? null : input.artifacts.writeWindow({ artifactId: "trace-" + episodeId, entries: result.steps }).reference;
        const disposition = agentEpisodeDisposition(result.exit, activeRun.reason ?? "cancelled");
        const final = await persist({
            status: disposition.status,
            termination: disposition.termination,
            completionCounts: visualCompletionCounts(disposition.status, true),
            playerDebrief: result.playerDebrief,
            trace: trace === null ? null : { id: trace.artifactId, kind: PLAYTEST_REPLAY_SEGMENT_KIND },
            toolTimeline: result.toolTimeline,
            launchReceipt: result.launchReceipt,
            launchLogs: result.launchLogs,
            pageSignals: result.pageSignals,
            toolCounts: result.toolCounts,
            reproduction:
                input.reproduction === null
                    ? null
                    : playtestReproductionOutcome({
                          source: input.reproduction.source,
                          reproduction: { launchSource: context.launchSource, launchReceipt: result.launchReceipt, pageSignals: result.pageSignals },
                          symptom: input.reproduction.symptom,
                          ...input.reproduction.progress()
                      }),
            frames: result.frames,
            stepCount: result.steps.length,
            startedAt,
            completedAt: result.completedAt,
            completeness: disposition.status === "completed" ? "complete" : result.steps.length > 0 ? "partial" : "unknown",
            missingReasons: disposition.missingReason === null ? [] : [disposition.missingReason],
            simulationWallMs: result.simulationWallMs
        });
        return {
            assignmentId: assignment.assignmentId,
            state: disposition.status,
            episodeId: final.episodeId,
            started: true,
            eligible: false,
            gameOutcome: null
        };
    } finally {
        episodeEnd.abort();
        await game?.close();
    }
}

function refuseReproduction(message: string): never {
    throw new PlaytestLaunchRefusedError("autodev_control_playtesting_reproduction_invalid", message);
}

/**
The source episode's tool timeline, as Runtime recorded it.
*/
function readSourceTimeline(artifacts: PlaytestArtifactStore, source: PlaytestEpisode): readonly PlaytestEpisodeToolEvent[] {
    if (source.toolTimeline === null) refuseReproduction("The source episode has no tool timeline to replay.");
    let text: string;
    try {
        text = new TextDecoder().decode(artifacts.readWindow(source.toolTimeline).bytes);
    } catch {
        throw new PlaytestLaunchRefusedError(
            "autodev_control_playtesting_reproduction_source_unavailable",
            "The source episode's tool timeline is no longer stored."
        );
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    return lines.map((line, index) => {
        const event: unknown = JSON.parse(line);
        assertPlaytestEpisodeToolEvent(event, index);
        return event;
    });
}

/**
Admit a reproduction: one episode, of the source's snapshot kind and
persona, looking for a symptom the source episode's record shows, replaying
the source's own admitted calls.
*/
async function admitReproduction(input: {
    readonly request: PlaytestLaunchRequest;
    readonly reproduction: NonNullable<PlaytestLaunchRequest["reproduction"]>;
    readonly repository: PlaytestingRepositoryOps;
    readonly workspaceId: string;
    readonly artifacts: PlaytestArtifactStore;
    readonly episodeTools: PlaytestEpisodeToolRegistry;
    readonly toolSurfaceVersion: string;
}): Promise<{ readonly launcher: PlaytestPlayerLauncher; readonly reproduction: BatchReproduction }> {
    const { request, reproduction } = input;
    if (request.limits.episodeCount !== 1) refuseReproduction("A reproduction plays exactly one episode.");
    const source = await input.repository.getEpisode(input.workspaceId, reproduction.source.episodeId);
    if (source?.batchId !== reproduction.source.batchId) refuseReproduction("The source episode is not in this workspace's batch.");
    if (source.launchSource.kind === "url") refuseReproduction("A running URL attests no build, so it cannot be reproduced on the same game.");
    if (request.launchSource.kind !== source.launchSource.kind) refuseReproduction("A reproduction launches the source episode's snapshot kind.");
    if (source.persona !== null && request.persona !== source.persona) refuseReproduction("A reproduction plays as the source episode's persona.");
    if (!isPlaytestSymptomObserved(reproduction.symptom, source)) refuseReproduction("The source episode's record does not show that symptom.");
    const launcher = createPlaytestReplayLauncher({
        registry: input.episodeTools,
        identity: playtestReplayPlayerIdentity(input.toolSurfaceVersion),
        calls: replayedPlaytestCalls(readSourceTimeline(input.artifacts, source))
    });
    return { launcher, reproduction: { source, symptom: reproduction.symptom, progress: () => launcher.progress() } };
}

function parsePlaytestLaunchRequest(request: unknown): PlaytestLaunchRequest {
    const parsed = playtestLaunchRequestSchema.safeParse(request);
    if (parsed.success) return parsed.data;
    throw new PlaytestMcpValidationError("The versioned PlaytestLaunchRequest is invalid.");
}

function canStartRuns(session: PlaytestRunControlActor): boolean {
    return RUNNER_ROLES.has(session.role);
}

function authorizeRunnerWorkspace(
    session: PlaytestMcpSession,
    requestedWorkspaceId: string | undefined,
    readWorkspaceCatalog: () => WorkspaceCatalogRead
): string {
    if (!canStartRuns(session)) {
        throw new PlaytestMcpAuthorizationError("playtest.run requires an authorized runner role.");
    }
    const workspaceId = authorizeWorkspace(requestedWorkspaceId, session);
    assertSessionWorkspaceRole(session, assertCanonicalWorkspaceEnabled(workspaceId, readWorkspaceCatalog));
    return workspaceId;
}

function requiredRunRepository(repository: PlaytestingRepositoryOps | undefined): PlaytestingRepositoryOps {
    if (!repository) {
        throw new PlaytestMcpUnavailableError("Playtest Data storage is unavailable; the run cannot be recorded.");
    }
    return repository;
}

function requiredLaunchIntentRepository(repository: PlaytestLaunchIntentRepository | undefined): PlaytestLaunchIntentRepository {
    if (!repository) {
        throw new PlaytestMcpUnavailableError("Durable launch-intent storage is unavailable; no playtest was started.");
    }
    return repository;
}

function assertLaunchIntentRequestId(requestId: string): void {
    if (!LAUNCH_INTENT_REQUEST_ID_PATTERN.test(requestId)) {
        throw new PlaytestMcpValidationError("requestId is invalid.");
    }
}

function assertRunWaitDuration(waitMs: number): void {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 30_000) {
        throw new PlaytestMcpValidationError("Run wait duration must be between 0 and 30000 milliseconds.");
    }
}

async function reserveLaunchIntent(input: {
    readonly repository: PlaytestLaunchIntentRepository;
    readonly workspaceId: string;
    readonly actorId: string;
    readonly request: PlaytestLaunchRequest;
    readonly assignmentCount: number;
}): Promise<PlaytestLaunchIntent> {
    if (!LAUNCH_INTENT_REQUEST_ID_PATTERN.test(input.request.requestId)) {
        throw new PlaytestMcpValidationError("requestId must be a client-generated 1-128 character launch key.");
    }
    const expectedHash = launchIntentHash(input.request);
    const resolveExisting = (intent: PlaytestLaunchIntent | null) => {
        if (!intent) return null;
        if (intent.workspaceId !== input.workspaceId || intent.actorId !== input.actorId || intent.requestId !== input.request.requestId) {
            throw new PlaytestMcpUnavailableError("Launch-intent storage returned a mismatched identity.");
        }
        if (intent.expiresAt !== "" && Date.parse(intent.expiresAt) <= Date.now()) {
            throw new PlaytestMcpConflictError("This requestId has expired. Check its recovery receipt before starting a new attempt.");
        }
        if (intent.launchIntentHash !== expectedHash) {
            throw new PlaytestMcpConflictError(
                "This requestId is already bound to a different immutable launch payload. Recover that request or choose a new requestId after reviewing the result."
            );
        }
        return intent;
    };
    const prior = resolveExisting(await input.repository.getLaunchIntent(input.workspaceId, input.actorId, input.request.requestId));
    if (prior) return prior;

    const createdAt = new Date().toISOString();
    const intent: PlaytestLaunchIntent = {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        requestId: input.request.requestId,
        launchIntentHash: expectedHash,
        batchId: "batch-" + randomUUID(),
        assignmentCount: input.assignmentCount,
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + LAUNCH_INTENT_RETENTION_MS).toISOString()
    };
    try {
        await input.repository.insertLaunchIntent(intent);
        return intent;
    } catch {
        // A transport failure may occur after ClickHouse committed the row. Read
        // back the same identity; never launch from an ambiguous insert ack.
        let persisted: PlaytestLaunchIntent | null;
        try {
            persisted = await input.repository.getLaunchIntent(input.workspaceId, input.actorId, input.request.requestId);
        } catch {
            throw new PlaytestMcpUnavailableError("Launch receipt persistence is ambiguous; recover this request before retrying.");
        }
        const resolved = resolveExisting(persisted);
        if (!resolved) {
            throw new PlaytestMcpUnavailableError("Runtime could not durably reserve the launch request; no game process was started.");
        }
        return resolved;
    }
}

type AnalystProcessCompletion = { readonly status: "fulfilled"; readonly result: PlaytestAnalystProcessResult } | { readonly status: "rejected" };

async function captureAnalystProcessCompletion(completion: Promise<PlaytestAnalystProcessResult>): Promise<AnalystProcessCompletion> {
    try {
        return { status: "fulfilled", result: await completion };
    } catch {
        return { status: "rejected" };
    }
}

export function createPlaytestRunControl(options: PlaytestRunControlOptions): PlaytestRunOwner {
    const {
        artifactStoreForWorkspace,
        playtestRepository,
        grantRepository = new WorkspacePlaytestingGrantRepository(),
        readWorkspaceCatalog = () => new ConfigRepository().readWorkspaceCatalog(),
        launchAnalystProcess,
        player,
        gameSandbox = new GameSessionSandbox(),
        episodeTools = new PlaytestEpisodeToolRegistry(),
        isVisualDriverAvailable = isPlaytestVisualBrowserDriverAvailable
    } = options;
    // Remove what an earlier Runtime's game sessions left behind before the
    // first episode of this one opens a session.
    void gameSandbox.recover().catch(() => undefined);
    const activeRuns = new Map<string, ActivePlaytestRun>();
    const analystReviewRuns = new Map<string, PlaytestAnalystReviewRun>();
    const activeAnalystRuns = new Map<string, ActiveAnalystReviewRun>();
    const completedRuns = new Map<string, { readonly workspaceId: string; readonly status: PlaytestRunStatus }>();
    const assignmentQueue = createKeyedSerialQueue();
    const finishRun = (batchId: string, terminal: PlaytestRunStatus, workspaceId: string): void => {
        const active = activeRuns.get(batchId);
        completedRuns.set(batchId, { workspaceId, status: terminal });
        activeRuns.delete(batchId);
        active?.resolveCompletion(terminal);
        while (completedRuns.size > 256) {
            const oldest = completedRuns.keys().next().value;
            if (oldest === undefined) break;
            completedRuns.delete(oldest);
        }
    };
    async function startRegisteredRun(
        workspaceId: string,
        execute: (onRegistered: OnRunRegistered) => Promise<{
            readonly batchId: string;
            readonly status: Exclude<PlaytestRunStatus["status"], "running" | "persisting">;
            readonly cancellation: RunCancellationReason | null;
        }>
    ): Promise<PlaytestRunStartReceipt> {
        const started = Promise.withResolvers<ActivePlaytestRun>();
        let registeredBatchId: string | null = null;
        const execution = execute((run) => {
            registeredBatchId = run.batchId;
            started.resolve(run);
        });
        async function settleExecution(): Promise<void> {
            let result: Awaited<typeof execution>;
            try {
                result = await execution;
            } catch (error) {
                // Before registration there is no active run for wait or status reads.
                if (registeredBatchId === null) {
                    started.reject(error);
                    return;
                }
                const active = activeRuns.get(registeredBatchId);
                const safeError = playtestMcpErrorDetails(error);
                if (safeError.code === "playtest_internal_error") {
                    writeErrorLine("playtest-mcp: internal operation failure.");
                }
                finishRun(
                    registeredBatchId,
                    {
                        batchId: registeredBatchId,
                        status: active?.reason ? "cancelled" : "failed",
                        cancellationReason: active?.reason ?? null,
                        result: active ? activeRunProgress(active) : null,
                        error: safeError
                    },
                    workspaceId
                );
                return;
            }

            finishRun(
                result.batchId,
                {
                    batchId: result.batchId,
                    status: result.cancellation === null ? result.status : "cancelled",
                    cancellationReason: result.cancellation,
                    result,
                    error: null
                },
                workspaceId
            );
        }

        void settleExecution();
        const run = await started.promise;
        const active = activeRuns.get(run.batchId);
        const completed = completedRuns.get(run.batchId);
        return startReceiptForRegisteredRun(run, active?.phase ?? completed?.status.status ?? "running");
    }

    async function startWithLaunchIntent(input: {
        readonly workspaceId: string;
        readonly actorId: string;
        readonly request: PlaytestLaunchRequest;
        readonly assignmentCount: number;
        readonly repository: PlaytestingRepositoryOps;
        readonly intentRepository: PlaytestLaunchIntentRepository;
        readonly execute: (intent: PlaytestLaunchIntent) => Parameters<typeof startRegisteredRun>[1];
    }): Promise<PlaytestRunStartReceipt> {
        const intent = await reserveLaunchIntent({
            repository: input.intentRepository,
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            request: input.request,
            assignmentCount: input.assignmentCount
        });
        const alreadyPersisted = await input.repository.getBatch(input.workspaceId, intent.batchId);
        if (alreadyPersisted) {
            return startReceiptForPersistedBatch({
                repository: input.repository,
                workspaceId: input.workspaceId,
                batch: alreadyPersisted,
                activeRun: activeRuns.get(alreadyPersisted.batchId),
                assignmentQueue
            });
        }
        return startRegisteredRun(input.workspaceId, input.execute(intent));
    }

    const pruneAnalystReviewHistory = (): void => {
        while (analystReviewRuns.size > MAX_RETAINED_ANALYST_RUNS) {
            const oldestTerminal = analystReviewRuns.keys().find((analysisId) => !activeAnalystRuns.has(analysisId));
            if (oldestTerminal === undefined) return;
            analystReviewRuns.delete(oldestTerminal);
        }
    };

    const finalizeAnalystRun = async (analysisId: string, result: PlaytestAnalystProcessResult): Promise<void> => {
        const active = activeAnalystRuns.get(analysisId);
        const current = analystReviewRuns.get(analysisId);
        if (!active || !current) return;
        activeAnalystRuns.delete(analysisId);

        const repository = requiredRunRepository(playtestRepository);
        let reviews: readonly PlaytestAnalystReviewReceipt[] = [];
        let isReviewReadFailed = false;
        try {
            reviews = await readPersistedAnalystReviews(repository, current);
        } catch {
            isReviewReadFailed = true;
        }
        const status = analystReviewRunStatus({
            run: current,
            result,
            reviews,
            reviewReadFailed: isReviewReadFailed
        });
        analystReviewRuns.set(analysisId, {
            ...current,
            status,
            finishedAt: new Date().toISOString(),
            reviews,
            error: analystReviewRunError({
                status,
                run: current,
                result,
                reviews,
                reviewReadFailed: isReviewReadFailed
            })
        });
        pruneAnalystReviewHistory();
    };

    const readGrant = (workspaceId: string): WorkspacePlaytestingGrant | null | undefined => {
        let grant: WorkspacePlaytestingGrant | null | undefined;
        try {
            grant = grantRepository.read(workspaceId);
        } catch {
            grant = undefined;
        }
        return grant;
    };

    const workspaceCheckout = (workspaceId: string): string | undefined => {
        const catalog = readWorkspaceCatalog();
        return catalog.status === "valid" ? catalog.workspaces.find((entry) => entry.id === workspaceId)?.localPath : undefined;
    };

    const capabilitiesFor = (session: PlaytestMcpSession, workspaceId: string): PlaytestRunCapabilities => {
        assertRunStatusReader(session);
        const authorizedWorkspaceId = authorizeWorkspace(workspaceId, session);
        const catalog = readWorkspaceCatalog();
        const workspace = catalog.status === "valid" ? catalog.workspaces.find((entry) => entry.id === authorizedWorkspaceId) : undefined;
        if (catalog.status === "valid") {
            if (!workspace) {
                throw new PlaytestMcpAuthorizationError("The requested workspace is not in the canonical catalog.");
            }
            assertSessionWorkspaceRole(session, workspace);
        }
        return projectPlaytestingCapabilities({
            workspaceId: authorizedWorkspaceId,
            session: {
                actor: session.actor,
                role: session.role,
                isOperatorAuthenticated: session.operatorAuthenticated === true,
                canStartRuns: canStartRuns(session)
            },
            workspaceCatalog: catalog.status,
            isWorkspaceEnabled: workspace?.enabled === true,
            grant: readGrant(authorizedWorkspaceId),
            isDriverAvailable: isVisualDriverAvailable(),
            isPlayerAvailable: player !== undefined,
            sandbox: gameSandbox.availability(),
            hasCheckout: workspace?.localPath !== undefined
        });
    };

    const playtestRunControl: PlaytestRunOwner = {
        getCapabilities(session, workspaceId) {
            return Promise.try(() => capabilitiesFor(session, workspaceId));
        },
        startRun(session, request) {
            const parsed = parsePlaytestLaunchRequest(request);
            const targetWorkspaceId = authorizeRunnerWorkspace(session, parsed.workspaceId, readWorkspaceCatalog);
            const repository = requiredRunRepository(playtestRepository);
            const intentRepository = requiredLaunchIntentRepository(options.launchIntentRepository);
            const assignmentCount = parsed.limits.episodeCount;
            const lockKey = "launch-intent\0" + targetWorkspaceId + "\0" + session.actor + "\0" + parsed.requestId;

            return assignmentQueue(lockKey, async () => {
                const priorReceipt = await priorLaunchReceiptForRequest({
                    repository,
                    intentRepository,
                    activeRuns,
                    assignmentQueue,
                    targetWorkspaceId,
                    session,
                    parsed
                });
                if (priorReceipt !== null) return priorReceipt;

                const { grant, source } = admitLaunch(
                    session,
                    parsed,
                    capabilitiesFor(session, targetWorkspaceId),
                    workspaceCheckout(targetWorkspaceId)
                );
                if (player === undefined) {
                    throw new PlaytestLaunchRefusedError(
                        "autodev_control_playtesting_launch_source_unavailable",
                        "Runtime has no playtester to dispatch."
                    );
                }
                const artifacts = artifactStoreForWorkspace(targetWorkspaceId, grant.evidenceRetentionDays * MILLISECONDS_PER_DAY);
                const replay =
                    parsed.reproduction === null
                        ? null
                        : await admitReproduction({
                              request: parsed,
                              reproduction: parsed.reproduction,
                              repository,
                              workspaceId: targetWorkspaceId,
                              artifacts,
                              episodeTools,
                              toolSurfaceVersion: player.identity.toolSurfaceVersion
                          });
                return startWithLaunchIntent({
                    workspaceId: targetWorkspaceId,
                    actorId: session.actor,
                    request: parsed,
                    assignmentCount,
                    repository,
                    intentRepository,
                    execute: (intent) => (onRegistered) =>
                        executeVisualBatch({
                            session,
                            workspaceId: targetWorkspaceId,
                            grant,
                            source,
                            request: parsed,
                            requestedBatchId: intent.batchId,
                            createdAt: intent.createdAt,
                            artifacts,
                            repository,
                            grantRepository,
                            activeRuns,
                            openVisualDriver: options.openVisualDriver ?? ((driverOptions) => PlaytestVisualBrowserDriver.open(driverOptions)),
                            player: replay?.launcher ?? player,
                            gameSandbox,
                            episodeTools,
                            onRegistered,
                            reproduction: replay?.reproduction ?? null
                        })
                });
            });
        },
        async lookupRunByRequest(session, workspaceId, requestId) {
            assertRunStatusReader(session);
            const authorizedWorkspaceId = authorizeExistingRunWorkspace(session, workspaceId, readWorkspaceCatalog);
            assertLaunchIntentRequestId(requestId);
            const intent = await requiredLaunchIntentRepository(options.launchIntentRepository).getLaunchIntent(
                authorizedWorkspaceId,
                session.actor,
                requestId
            );
            if (!intent) {
                return {
                    requestId,
                    state: "not-found",
                    batchId: null,
                    assignmentCount: null,
                    assignmentIds: [],
                    sessions: [],
                    createdAt: null,
                    status: null
                };
            }
            if (intent.workspaceId !== authorizedWorkspaceId || intent.actorId !== session.actor || intent.requestId !== requestId) {
                throw new PlaytestMcpUnavailableError("Launch-intent storage returned a mismatched identity.");
            }
            if (Date.parse(intent.expiresAt) <= Date.now()) {
                return {
                    requestId,
                    state: "expired",
                    batchId: null,
                    assignmentCount: null,
                    assignmentIds: [],
                    sessions: [],
                    createdAt: null,
                    status: null
                };
            }
            const repository = requiredRunRepository(playtestRepository);
            const activeRun = activeRuns.get(intent.batchId);
            if (activeRun) {
                if (
                    activeRun.batchId !== intent.batchId ||
                    activeRun.workspaceId !== authorizedWorkspaceId ||
                    activeRun.assignmentCount !== intent.assignmentCount ||
                    activeRun.assignmentIds.length !== intent.assignmentCount ||
                    activeRun.sessions.length !== intent.assignmentCount
                ) {
                    throw new PlaytestMcpUnavailableError("The active launch receipt does not match its workspace-scoped intent.");
                }
                return {
                    requestId,
                    state: "accepted",
                    ...startReceiptForRegisteredRun(activeRun)
                };
            }
            const batch = await repository.getBatch(authorizedWorkspaceId, intent.batchId);
            if (!batch) {
                return {
                    requestId,
                    state: "pending",
                    batchId: intent.batchId,
                    assignmentCount: intent.assignmentCount,
                    assignmentIds: [],
                    sessions: [],
                    createdAt: intent.createdAt,
                    status: null
                };
            }
            if (
                batch.batchId !== intent.batchId ||
                batch.workspaceId !== authorizedWorkspaceId ||
                batch.budget.assignedEpisodes !== intent.assignmentCount
            ) {
                throw new PlaytestMcpUnavailableError("The persisted launch receipt does not match its workspace-scoped frozen batch.");
            }
            const receipt = await startReceiptForPersistedBatch({
                repository,
                workspaceId: authorizedWorkspaceId,
                batch,
                activeRun: activeRuns.get(batch.batchId),
                assignmentQueue
            });
            return {
                requestId,
                state: "accepted",
                ...receipt
            };
        },
        async listActiveRuns(session, workspaceId) {
            assertRunStatusReader(session);
            const authorizedWorkspaceId = authorizeExistingRunWorkspace(session, workspaceId, readWorkspaceCatalog);
            if (playtestRepository) {
                const reconcilePage = async (cursor: string | undefined, seenCursors: ReadonlySet<string>): Promise<void> => {
                    const page = await playtestRepository.listBatches(
                        { workspaceId: authorizedWorkspaceId, status: "running" },
                        { limit: 500, ...(cursor && { cursor }) }
                    );
                    const interrupted = page.rows.filter((batch) => !activeRuns.has(batch.batchId));
                    await mapConcurrentOrdered(interrupted, 4, (batch) =>
                        readStoredRunStatus(playtestRepository, authorizedWorkspaceId, batch.batchId, assignmentQueue)
                    );
                    const nextCursor = page.nextCursor ?? undefined;
                    if (!nextCursor) return;
                    if (seenCursors.has(nextCursor)) {
                        throw new PlaytestMcpUnavailableError("Playtest Data returned a repeated cursor while reconciling active runs.");
                    }
                    const nextSeenCursors = new Set(seenCursors);
                    nextSeenCursors.add(nextCursor);
                    await reconcilePage(nextCursor, nextSeenCursors);
                };
                await reconcilePage(undefined, new Set());
            }
            return activeRuns
                .values()
                .filter((run) => run.workspaceId === authorizedWorkspaceId)
                .map((run) => ({
                    batchId: run.batchId,
                    assignmentCount: run.assignmentCount,
                    createdAt: run.createdAt,
                    sessions: run.sessions,
                    status: activeRunStatus(run)
                }))
                .toArray();
        },
        cancelRun(session, workspaceId, batchId) {
            if (!RUNNER_ROLES.has(session.role)) {
                throw new PlaytestMcpAuthorizationError("Run cancellation requires an authorized runner role.");
            }
            const authorizedWorkspaceId = authorizeExistingRunWorkspace(session, workspaceId, readWorkspaceCatalog);
            const run = activeRuns.get(batchId);
            if (!run || run.workspaceId !== authorizedWorkspaceId || run.phase !== "running") {
                throw new PlaytestMcpValidationError("No active run with that identifier exists in the authorized workspace.");
            }
            return {
                batchId,
                cancellationRequested: didCancelActiveRun(run)
            };
        },
        async waitForRun(session, workspaceId, batchId, waitMs, signal) {
            assertRunStatusReader(session);
            const authorizedWorkspaceId = authorizeExistingRunWorkspace(session, workspaceId, readWorkspaceCatalog);
            assertRunWaitDuration(waitMs);
            const active = activeRuns.get(batchId);
            const completed = completedRuns.get(batchId);
            if ((active && active.workspaceId !== authorizedWorkspaceId) || (completed && completed.workspaceId !== authorizedWorkspaceId)) {
                throw new PlaytestMcpAuthorizationError("The run is not owned by the authorized workspace.");
            }
            if (!active && !completed) {
                const repository = playtestRepository;
                if (!repository) {
                    throw new PlaytestMcpUnavailableError("Playtest Data storage is unavailable for persisted run status.");
                }
                return readStoredRunStatus(repository, authorizedWorkspaceId, batchId, assignmentQueue);
            }
            if (active && waitMs > 0) {
                await didSettleWithin(active.completion, waitMs, signal);
            }
            const terminal = completedRuns.get(batchId);
            if (terminal) return terminal.status;
            const current = activeRuns.get(batchId);
            if (!current) {
                throw new PlaytestMcpUnavailableError("Run status expired before it could be read.");
            }
            return activeRunStatus(current);
        },
        async shutdown() {
            const active = activeRuns.values().toArray();
            const activeAnalysts = activeAnalystRuns.values().toArray();
            for (const run of active) didCancelActiveRun(run);
            for (const analysis of activeAnalysts) analysis.process.terminate();
            if (active.length === 0 && activeAnalysts.length === 0) return;
            await didSettleWithin(
                Promise.allSettled([...active.map((run) => run.completion), ...activeAnalysts.map((analysis) => analysis.process.completion)]),
                RUN_SHUTDOWN_GRACE_MS
            );
        },
        dispatchAnalystReview(session, workspaceId, episodeIds) {
            // Who may dispatch, and for which workspace, is settled before
            // anything about the request is: an unauthorized caller learns
            // nothing from the selection it sent.
            assertPlaytestToolRole(session.role, PLAYTEST_OWNER_ROLES, "Console playtest analyst dispatch");
            const authorizedWorkspaceId = authorizeWorkspace(workspaceId, session);
            assertAnalysisSelection(episodeIds);
            return assignmentQueue("analyst-review-dispatch", async () => {
                if (!launchAnalystProcess) {
                    throw new PlaytestMcpUnavailableError("Runtime analyst dispatch is not configured.");
                }
                if (activeAnalystRuns.size >= MAX_ACTIVE_ANALYST_RUNS) {
                    throw new PlaytestMcpUnavailableError("Runtime analyst capacity is full; wait for a current review to finish.");
                }

                const repository = requiredRunRepository(playtestRepository);
                const sessions = await Promise.all(
                    episodeIds.map(async (episodeId) => {
                        const episode = await repository.getEpisode(authorizedWorkspaceId, episodeId);
                        const batch = episode === null ? null : await repository.getBatch(authorizedWorkspaceId, episode.batchId);
                        if (episode === null || batch === null) {
                            throw new PlaytestMcpValidationError("No session with that identifier exists in the authorized workspace.");
                        }
                        return { episode, batch };
                    })
                );
                return dispatchVisualDiscoveryReview({
                    workspaceId: authorizedWorkspaceId,
                    actor: session.actor,
                    sessions,
                    repository,
                    artifactStoreForWorkspace,
                    analystReviewRuns,
                    activeAnalystRuns,
                    launchAnalystProcess,
                    finalizeAnalystRun,
                    pruneAnalystReviewHistory
                });
            });
        },
        listAnalystReviewRuns: (session, workspaceId) =>
            Promise.try(() => {
                assertPlaytestToolRole(session.role, ANALYST_STATUS_READER_ROLES, "Console playtest analyst status");
                const authorizedWorkspaceId = authorizeWorkspace(workspaceId, session);
                const workspaceRuns = analystReviewRuns
                    .values()
                    .filter((run) => run.workspaceId === authorizedWorkspaceId)
                    .toArray()
                    .sort((left, right) => ANALYST_REVIEW_RUN_COLLATOR.compare(right.createdAt, left.createdAt));
                const active = workspaceRuns.filter((run) => run.status === "running");
                const recent = workspaceRuns.filter((run) => run.status !== "running").slice(0, Math.max(0, 20 - active.length));
                return {
                    runs: [...active, ...recent].sort((left, right) => ANALYST_REVIEW_RUN_COLLATOR.compare(right.createdAt, left.createdAt))
                };
            })
    };
    return playtestRunControl;
}

/**
What one visual discovery dispatch reports back to the caller.
*/
interface VisualDiscoveryReviewDispatch {
    readonly run: PlaytestAnalystReviewRun | null;
    readonly packets: readonly PlaytestAnalystDispatchPacket[];
    readonly receipts: readonly PlaytestAnalystDispatchReceipt[];
    readonly budget: readonly PlaytestAnalystReviewBudget[];
}

/**
Start one analyst process, reporting a launch failure as unavailable.

The launcher throws when the analyst process cannot start at all. The
caller reports that as an unavailable dispatch rather than as a review
that ran and failed.
*/
function startAnalystProcess(input: {
    readonly launchAnalystProcess: PlaytestAnalystProcessLauncher;
    readonly analysisId: string;
    readonly workspaceId: string;
    readonly actor: string;
    readonly episodeIds: readonly string[];
    readonly failureMessage: string;
}): PlaytestAnalystProcess {
    try {
        return input.launchAnalystProcess({
            analysisId: input.analysisId,
            workspaceId: input.workspaceId,
            actor: input.actor,
            episodeIds: input.episodeIds
        });
    } catch (error) {
        throw new PlaytestMcpUnavailableError(error instanceof Error ? error.message : input.failureMessage);
    }
}

/**
Dispatch one visual discovery review.

A visual discovery batch reviews one episode at a time against its frozen
assignment inventory, and the frozen inventory is the review cap: one
review per assignment. The dispatch reports the episode it refused rather
than starting a review it cannot complete.
*/
/**
Why one requested session cannot join a discovery packet, or null when it
can. Budgets are per batch: each frozen assignment gets one review, so a
session counts against its batch's cap with every review and running
reservation already held there and every session this dispatch accepted
before it.
*/
function analystSessionRefusal(input: {
    readonly episode: PlaytestEpisode;
    readonly batch: PlaytestBatch;
    readonly reserved: readonly string[];
    readonly reviewed: boolean;
    readonly budget: PlaytestAnalystReviewBudget;
    readonly accepted: number;
    readonly measurementVersion: string | null;
}): Pick<PlaytestAnalystDispatchReceipt, "reason" | "detail"> | null {
    const { episode, batch } = input;
    if (batch.status === "running" || batch.status === "queued") {
        return { reason: "run-not-terminal", detail: "Visual discovery review requires a terminal run and its frozen visual assignment manifest." };
    }
    if (episode.stepCount < 1 || episode.trace === null) {
        return { reason: "packet-unavailable", detail: "The visual session has no persisted trace steps to review." };
    }
    if (input.reserved.includes(episode.episodeId)) {
        return { reason: "review-already-running", detail: "A discovery review for this visual episode is already running." };
    }
    if (input.reviewed) {
        return { reason: "review-already-submitted", detail: "This visual discovery episode already has a persisted analyst review." };
    }
    if (input.budget.remaining - input.accepted < 1) {
        return { reason: "critique-budget-exhausted", detail: "The visual batch's one-review-per-frozen-assignment discovery cap is exhausted." };
    }
    if (input.measurementVersion !== null && batch.measurementVersion !== input.measurementVersion) {
        return {
            reason: "measurement-version-differs",
            detail: "The sessions of one packet must share one measurement version; review this session in its own packet."
        };
    }
    return null;
}

async function analystBatchBudget(input: {
    readonly workspaceId: string;
    readonly batch: PlaytestBatch;
    readonly requested: number;
    readonly reserved: readonly string[];
    readonly repository: PlaytestingRepositoryOps;
}): Promise<PlaytestAnalystReviewBudget> {
    const assignments = input.batch.assignmentInventory.manifest.assignments;
    const assignmentEpisodeIds = assignments.map((assignment) => playtestVisualEpisodeRecordId(input.batch.batchId, assignment.assignmentId));
    const priorDiscoveryReviews = await mapConcurrentOrdered(assignmentEpisodeIds, 4, (episodeId) =>
        input.repository.getLatestDiscoveryReviewForEpisode(input.workspaceId, episodeId)
    );
    const actualCritiques = priorDiscoveryReviews.filter((review) => review !== null).length;
    const reserved = assignmentEpisodeIds.filter((episodeId) => input.reserved.includes(episodeId)).length;
    return {
        batchId: input.batch.batchId,
        reviewCap: assignments.length,
        actualCritiques,
        reserved,
        requested: input.requested,
        remaining: Math.max(0, assignments.length - actualCritiques - reserved)
    };
}

/**
Dispatch one analyst over one packet of every requested session that can
join it, each refused session accounted for by a receipt. The packet's
sessions are each other's only cross-session context.
*/
async function dispatchVisualDiscoveryReview(input: {
    readonly workspaceId: string;
    readonly actor: string;
    readonly sessions: readonly { readonly episode: PlaytestEpisode; readonly batch: PlaytestBatch }[];
    readonly repository: PlaytestingRepositoryOps;
    readonly artifactStoreForWorkspace: (workspaceId: string) => PlaytestArtifactStore;
    readonly analystReviewRuns: Map<string, PlaytestAnalystReviewRun>;
    readonly activeAnalystRuns: Map<string, ActiveAnalystReviewRun>;
    readonly launchAnalystProcess: PlaytestAnalystProcessLauncher;
    readonly finalizeAnalystRun: (analysisId: string, result: PlaytestAnalystProcessResult) => Promise<void>;
    readonly pruneAnalystReviewHistory: () => void;
}): Promise<VisualDiscoveryReviewDispatch> {
    const reserved = input.analystReviewRuns
        .values()
        .filter((run) => run.workspaceId === input.workspaceId && run.status === "running")
        .flatMap((run) => run.packets.map((packet) => packet.episodeId))
        .toArray();
    const batches = new Map(input.sessions.map(({ batch }) => [batch.batchId, batch]));
    const budgets = new Map(
        await Promise.all(
            batches.values().map(async (batch) => {
                const requested = input.sessions.filter((session) => session.batch.batchId === batch.batchId).length;
                const budget = await analystBatchBudget({ workspaceId: input.workspaceId, batch, requested, reserved, repository: input.repository });
                return [batch.batchId, budget] as const;
            })
        )
    );
    const reviewed = await mapConcurrentOrdered(input.sessions, 4, (session) =>
        input.repository.getLatestDiscoveryReviewForEpisode(input.workspaceId, session.episode.episodeId)
    );
    const accepted: { readonly episode: PlaytestEpisode; readonly batch: PlaytestBatch }[] = [];
    const receipts: PlaytestAnalystDispatchReceipt[] = [];
    for (const [index, session] of input.sessions.entries()) {
        const refusal = analystSessionRefusal({
            ...session,
            reserved,
            reviewed: reviewed[index] !== null,
            budget: budgets.get(session.batch.batchId)!,
            accepted: accepted.filter((candidate) => candidate.batch.batchId === session.batch.batchId).length,
            measurementVersion: accepted[0]?.batch.measurementVersion ?? null
        });
        if (refusal === null) accepted.push(session);
        else receipts.push({ episodeId: session.episode.episodeId, batchId: session.batch.batchId, ...refusal });
    }
    const budget = budgets
        .values()
        .map((entry) => {
            const reserving = accepted.filter((session) => session.batch.batchId === entry.batchId).length;
            return { ...entry, reserved: entry.reserved + reserving, remaining: Math.max(0, entry.remaining - reserving) };
        })
        .toArray();
    if (accepted.length === 0) return { run: null, packets: [], receipts, budget: budgets.values().toArray() };

    const preparedPacket = await readPreparedReviewPacket({
        workspaceId: input.workspaceId,
        episodes: accepted.map((session) => session.episode),
        repository: input.repository,
        artifacts: input.artifactStoreForWorkspace(input.workspaceId)
    });
    const packets: PlaytestAnalystDispatchPacket[] = accepted.map((session) => ({
        episodeId: session.episode.episodeId,
        batchId: session.batch.batchId,
        packet: preparedPacket.packet,
        artifact: preparedPacket.artifact
    }));
    const analysisId = randomUUID();
    const createdAt = new Date().toISOString();
    const episodeIds = accepted.map((session) => session.episode.episodeId);
    const record: PlaytestAnalystReviewRun = {
        analysisId,
        workspaceId: input.workspaceId,
        analysisKind: "discovery",
        status: "running",
        createdAt,
        finishedAt: null,
        requestedEpisodeIds: input.sessions.map((session) => session.episode.episodeId),
        packets: packets.map((packet) => ({ episodeId: packet.episodeId, batchId: packet.batchId, packetId: preparedPacket.packet.packetId })),
        receipts,
        budget,
        reviews: [],
        error: null
    };
    const process = startAnalystProcess({
        launchAnalystProcess: input.launchAnalystProcess,
        analysisId,
        workspaceId: input.workspaceId,
        actor: input.actor,
        episodeIds,
        failureMessage: "The discovery analyst process could not be started."
    });
    input.analystReviewRuns.set(analysisId, record);
    input.activeAnalystRuns.set(analysisId, { process });
    void captureAnalystProcessCompletion(process.completion).then((completion) => {
        if (completion.status === "fulfilled") return input.finalizeAnalystRun(analysisId, completion.result);
        return input.finalizeAnalystRun(analysisId, {
            exitCode: null,
            signal: null,
            timedOut: false,
            launchFailed: true,
            diagnostic: null
        });
    });
    input.pruneAnalystReviewHistory();
    return {
        run: record,
        packets,
        receipts,
        budget: record.budget
    };
}

/**
The frozen packet over these sessions, the same whichever order they are
named in.
*/
export async function readPreparedReviewPacket(input: {
    readonly workspaceId: string;
    readonly episodes: readonly PlaytestEpisode[];
    readonly repository: PlaytestingRepositoryOps;
    readonly artifacts: PlaytestArtifactStore;
}): Promise<Pick<PlaytestAnalystDispatchPacket, "packet" | "artifact">> {
    const { workspaceId, repository, artifacts } = input;
    const sessions = await Promise.all(
        input.episodes.map(async (episode) => {
            if (!episode.assignmentId) {
                throw new PlaytestMcpValidationError("Historical episodes without frozen assignment identity have no analyst packet.");
            }
            const batch = await repository.getBatch(workspaceId, episode.batchId);
            if (!batch) {
                throw new PlaytestMcpUnavailableError("The episode's batch is unavailable in the authorized workspace.");
            }
            return { episode, batch };
        })
    );
    try {
        const { packet, artifact } = preparePlaytestDiscoveryEvidencePacket({ workspaceId, sessions, artifacts });
        return { packet, artifact };
    } catch (error) {
        throw new PlaytestMcpUnavailableError(
            error instanceof Error ? "The visual discovery packet is unavailable: " + error.message : "The visual discovery packet is unavailable."
        );
    }
}

export function playtestMcpErrorDetails(error: unknown): {
    readonly code: string;
    readonly category: string;
    readonly retryable: boolean;
    readonly message: string;
} {
    if (error instanceof PlaytestSourceUnavailableError) {
        return {
            code: "playtest_data_source_unavailable",
            category: "data-source",
            retryable: true,
            message: "Playtest Data is temporarily unavailable."
        };
    }
    if (error instanceof PlaytestInvalidCursorError) {
        return {
            code: "playtest_invalid_cursor",
            category: "validation",
            retryable: false,
            message: "The playtesting cursor is invalid."
        };
    }
    if (error instanceof PlaytestSessionContextError) {
        return {
            code: error.code,
            category: error.status === 403 ? "authorization" : "validation",
            retryable: false,
            message: error.message
        };
    }
    if (error instanceof PlaytestMcpAuthorizationError) {
        return {
            code: "playtest_forbidden",
            category: "authorization",
            retryable: false,
            message: "The playtesting request is not authorized."
        };
    }
    if (error instanceof PlaytestMcpConflictError) {
        return {
            code: "playtest_request_id_conflict",
            category: "conflict",
            retryable: false,
            message: error.message
        };
    }
    if (error instanceof PlaytestReviewNarrativeValidationError) {
        return {
            code: "playtest_review_narrative_too_terse",
            category: "validation",
            retryable: false,
            message: error.message
        };
    }
    if (error instanceof PlaytestAnalysisSelectionError) {
        return {
            code: "playtest_analysis_selection_invalid",
            category: "validation",
            retryable: false,
            message: error.message
        };
    }
    if (error instanceof PlaytestReviewGroundingValidationError) {
        return {
            code: "playtest_review_narrative_not_grounded",
            category: "validation",
            retryable: false,
            message: error.message
        };
    }
    if (error instanceof PlaytestMcpValidationError) {
        return {
            code: "playtest_invalid_request",
            category: "validation",
            retryable: false,
            message: "The playtesting request is invalid or unsupported."
        };
    }
    if (error instanceof PlaytestMcpUnavailableError) {
        return {
            code: "playtest_unavailable",
            category: "unavailable",
            retryable: true,
            message: "The requested playtesting capability or storage is unavailable."
        };
    }
    return {
        code: "playtest_internal_error",
        category: "internal",
        retryable: false,
        message: "The playtesting operation failed. See Runtime diagnostics."
    };
}
