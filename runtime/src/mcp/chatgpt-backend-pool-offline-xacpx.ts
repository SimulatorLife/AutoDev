/**
Fixed public startup diagnostics and offline retained coordinator journal
fallbacks for XACPX backends when no live coordinator generation is available.
*/
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { compareStrings } from "../shared/sorting.ts";
import {
    readXacpxCoordinatorCheckpoint,
    XACPX_COORDINATOR_JOURNAL_ENV,
    type XacpxCoordinatorCheckpoint,
    xacpxCoordinatorJournalDirectory
} from "../xacpx/coordinator-journal.ts";
import {
    TERMINAL_XACPX_AGENT_MESSAGE_STATES,
    TERMINAL_XACPX_PEER_STATES,
    TERMINAL_XACPX_TASK_STATES,
    type XacpxPeerRequestRecord,
    type XacpxTaskRecord
} from "../xacpx/orchestration-contracts.ts";

type JsonRecord = Record<string, unknown>;
type OfflineXacpxPayload = Record<string, unknown>;

const NO_LIVE_ROUTER_GENERATION_PATTERN = /No live router worker generation is available for XACPX orchestration\./u;
const XACPX_ORCHESTRATION_IPC_UNAVAILABLE_PATTERN = /xacpx daemon orchestration IPC is unavailable|connect (?:ENOENT|ECONNREFUSED|ECONNRESET)\b/u;
const XACPX_IPC_PERMISSION_DENIED_PATTERN = /connect (?:EACCES|EPERM)\b/u;
const XACPX_WORKSPACE_UNCONFIGURED_PATTERN = /workspace "[^"\r\n]*" is not configured/u;
const XACPX_SESSION_CONFLICT_PATTERN = /conflicts with an existing logical session|already bound to workspace/u;
const XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN =
    /ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN|The XACPX worker did not reply\. The request may have executed\./u;
const XACPX_SESSION_AFFINITY_UNAVAILABLE_PATTERN =
    /ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE|The Router could not record the coordinator's session ownership\./u;
const XACPX_SESSION_GENERATION_LOST_PATTERN = /ORCHESTRATION_SESSION_GENERATION_LOST|The Router worker that owned this XACPX coordinator is gone\./u;
const XACPX_ORCHESTRATION_UNAVAILABLE_PATTERN = /ORCHESTRATION_UNAVAILABLE/u;
const XACPX_PROCESS_PERMISSION_DENIED_PATTERN = /\b(?:EACCES|EPERM|Operation not permitted|Permission denied)\b/u;

const XACPX_GENERATION_LOST_CODE = "ORCHESTRATION_SESSION_GENERATION_LOST";
const XACPX_GENERATION_LOST_PROOF = "The Router worker that owned this XACPX coordinator is gone.";
const XACPX_UNAVAILABLE_PATTERN =
    /Router has no live XACPX worker generation|Router XACPX orchestration(?: IPC)? is unavailable|No live router worker generation is available for XACPX orchestration\.|ORCHESTRATION_UNAVAILABLE/u;
const XACPX_OFFLINE_READ_ONLY_TOOLS = new Set(["task_list", "task_get", "peer_list", "peer_get", "agent_message_get"]);

/**
Map only recognized XACPX startup failures to fixed public diagnostics.
Never return arbitrary upstream stderr, which can include private paths,
coordinator identifiers or credential material.
*/
export function classifyXacpxStartupFailure(stderr: string): string {
    // The stderr buffer spans multiple startup observations. An explicit
    // unknown outcome must dominate a later or earlier no-worker report.
    if (XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN.test(stderr)) return "The XACPX worker did not confirm the coordinator request";
    if (NO_LIVE_ROUTER_GENERATION_PATTERN.test(stderr)) {
        return "Router has no live XACPX worker generation. The reported request was rejected before forwarding; other pending operations may be uncertain. Continue independent work or, if a delegated role is required for an open goal, set providerWaitRole with update_goal and wait for authoritative readiness. Never replay uncertain operations.";
    }
    if (XACPX_ORCHESTRATION_IPC_UNAVAILABLE_PATTERN.test(stderr)) return "Router XACPX orchestration IPC is unavailable";
    if (XACPX_IPC_PERMISSION_DENIED_PATTERN.test(stderr)) return "Router XACPX IPC connection was denied";
    if (XACPX_WORKSPACE_UNCONFIGURED_PATTERN.test(stderr)) return "XACPX coordinator workspace configuration was rejected";
    if (XACPX_SESSION_CONFLICT_PATTERN.test(stderr)) return "XACPX coordinator identity conflicts with its registered workspace";
    if (XACPX_SESSION_AFFINITY_UNAVAILABLE_PATTERN.test(stderr)) return "The Router could not record XACPX coordinator ownership";
    if (XACPX_SESSION_GENERATION_LOST_PATTERN.test(stderr)) return "The Router worker that owned this XACPX coordinator is gone";
    if (XACPX_ORCHESTRATION_UNAVAILABLE_PATTERN.test(stderr)) return "Router XACPX orchestration is unavailable";
    if (XACPX_PROCESS_PERMISSION_DENIED_PATTERN.test(stderr)) return "XACPX startup encountered a filesystem or process permission denial";
    return "XACPX startup failed before MCP initialization; inspect Router and launcher diagnostics";
}

export function isXacpxUnavailableText(text: string): boolean {
    return !XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN.test(text) && XACPX_UNAVAILABLE_PATTERN.test(text);
}

/** Collect all error evidence before classifying any particular reply. An
explicit ambiguous outcome must not be masked by a contradictory text block. */
function xacpxFailureTexts(response: JsonRecord): readonly string[] {
    const texts: string[] = [];
    if (isRecord(response.error) && typeof response.error.message === "string") texts.push(response.error.message);
    const result = isRecord(response.result) ? response.result : null;
    if (result?.isError === true && Array.isArray(result.content)) {
        for (const entry of result.content) {
            if (isRecord(entry) && typeof entry.text === "string") texts.push(entry.text);
        }
    }
    return texts;
}

/** The pinned frontend carries an orchestration error code in these result
shapes. A malformed or conflicting structured failure cannot be overridden by
text from the same response. Undefined means the legacy text-only form. */
function xacpxStructuredFailureCode(response: JsonRecord): string | null | undefined {
    const result = isRecord(response.result) ? response.result : null;
    const structured = isRecord(result?.structuredContent) ? result.structuredContent : null;
    const error = isRecord(structured?.error) ? structured.error : null;
    return result?.isError !== true || result.structuredContent === undefined ? undefined : typeof error?.code === "string" ? error.code : null;
}

/** Only a consistent live-worker-unavailable response permits retained
read-only evidence in place of the live response. */
export function isXacpxUnavailableResponse(response: JsonRecord): boolean {
    const texts = xacpxFailureTexts(response);
    const code = xacpxStructuredFailureCode(response);
    return (
        (code === undefined || code === "ORCHESTRATION_UNAVAILABLE") &&
        texts.every((text) => !XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN.test(text)) &&
        texts.some(isXacpxUnavailableText)
    );
}

/** Only the proxy's fixed pre-forward generation-loss message or its pinned
frontend typed representation permits automatic reissue. Arbitrary provider
or refusal prose containing that message is not a pre-forward receipt. */
export function isXacpxGenerationLostResponse(response: JsonRecord): boolean {
    const texts = xacpxFailureTexts(response);
    const code = xacpxStructuredFailureCode(response);
    if (code !== undefined && code !== XACPX_GENERATION_LOST_CODE) return false;
    if (texts.some((text) => XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN.test(text))) return false;
    const isExactProof = (text: string) => {
        const normalized = text.trim();
        return (
            normalized === XACPX_GENERATION_LOST_CODE ||
            normalized === XACPX_GENERATION_LOST_PROOF ||
            normalized === `${XACPX_GENERATION_LOST_CODE}: ${XACPX_GENERATION_LOST_PROOF}` ||
            (code === XACPX_GENERATION_LOST_CODE && normalized === `XACPX observation did not complete (${XACPX_GENERATION_LOST_CODE}).`)
        );
    };
    return (code === XACPX_GENERATION_LOST_CODE || texts.length > 0) && texts.every(isExactProof);
}

function xacpxJournalRootForEnvironment(environment: Readonly<Record<string, string>> | undefined): string {
    const explicit = environment?.[XACPX_COORDINATOR_JOURNAL_ENV]?.trim() || process.env[XACPX_COORDINATOR_JOURNAL_ENV]?.trim();
    if (explicit) return explicit;
    const codexHome = environment?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
    if (codexHome) return xacpxCoordinatorJournalDirectory(codexHome);
    return path.join(autodevRunDirectory(environment ?? process.env), "xacpx-coordinators");
}

function annotateOfflineXacpxTask(task: XacpxTaskRecord): XacpxTaskRecord & { readonly liveStatusUnverified?: boolean } {
    return {
        ...task,
        ...(!TERMINAL_XACPX_TASK_STATES.has(task.status) && { liveStatusUnverified: true })
    };
}

function annotateOfflineXacpxPeer(peer: XacpxPeerRequestRecord): XacpxPeerRequestRecord & { readonly liveStatusUnverified?: boolean } {
    return {
        ...peer,
        ...(!TERMINAL_XACPX_PEER_STATES.has(peer.status) && { liveStatusUnverified: true })
    };
}

function offlineXacpxPayloadBase(unavailableReason: string): OfflineXacpxPayload {
    return {
        source: "retained_coordinator_journal",
        liveWorkerUnavailable: true,
        reason: unavailableReason
    };
}

function offlineXacpxStatusFilter(parameters: JsonRecord): string | null {
    return typeof parameters.status === "string" && parameters.status.trim().length > 0 ? parameters.status.trim() : null;
}

function offlineXacpxCallerAlias(parameters: JsonRecord): string | null {
    return typeof parameters.callerAlias === "string" && parameters.callerAlias.trim().length > 0 ? parameters.callerAlias.trim() : null;
}

function offlineXacpxTaskListPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const statusFilter = offlineXacpxStatusFilter(parameters);
    const sort = parameters.sort === "createdAt" ? "createdAt" : "updatedAt";
    const order = parameters.order === "asc" ? 1 : -1;
    const tasks = checkpoint.tasks
        .filter((task) => !statusFilter || task.status === statusFilter)
        .sort((a, b) => compareStrings(a[sort], b[sort]) * order)
        .map(annotateOfflineXacpxTask);
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        mayHaveExecuted: checkpoint.mayHaveExecuted,
        tasks
    };
}

function offlineXacpxTaskGetPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const taskId = typeof parameters.taskId === "string" ? parameters.taskId.trim() : "";
    const task = taskId ? (checkpoint.tasks.find((entry) => entry.taskId === taskId) ?? null) : null;
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        task: task ? annotateOfflineXacpxTask(task) : null
    };
}

function offlineXacpxPeerListPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const statusFilter = offlineXacpxStatusFilter(parameters);
    const callerAlias = offlineXacpxCallerAlias(parameters);
    const peers = checkpoint.peers
        .filter((peer) => {
            if (statusFilter && peer.status !== statusFilter) return false;
            if (callerAlias && peer.originator.alias !== callerAlias && peer.target.alias !== callerAlias) return false;
            return true;
        })
        .map(annotateOfflineXacpxPeer);
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        peers
    };
}

function offlineXacpxPeerGetPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const requestId = typeof parameters.requestId === "string" ? parameters.requestId.trim() : "";
    const callerAlias = offlineXacpxCallerAlias(parameters);
    const peer = requestId
        ? (checkpoint.peers.find(
              (entry) =>
                  entry.requestId === requestId && (!callerAlias || entry.originator.alias === callerAlias || entry.target.alias === callerAlias)
          ) ?? null)
        : null;
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        peer: peer ? annotateOfflineXacpxPeer(peer) : null
    };
}

function offlineXacpxMessageGetPayload(
    parameters: JsonRecord,
    checkpoint: XacpxCoordinatorCheckpoint,
    unavailableReason: string
): OfflineXacpxPayload {
    const messageId = typeof parameters.messageId === "string" ? parameters.messageId : "";
    const message =
        checkpoint.messages?.find((entry) => entry.messageId === messageId && entry.coordinatorSession === checkpoint.coordinatorSession) ?? null;
    const isLiveStatusUnverified = !message || !TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(message.status);
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        ...(isLiveStatusUnverified && { liveStatusUnverified: true }),
        message: message && { ...message, ...(isLiveStatusUnverified && { liveStatusUnverified: true }) }
    };
}

function offlineXacpxPayload(
    toolName: string,
    parameters: JsonRecord,
    checkpoint: XacpxCoordinatorCheckpoint,
    unavailableReason: string
): OfflineXacpxPayload {
    if (toolName === "task_list") return offlineXacpxTaskListPayload(parameters, checkpoint, unavailableReason);
    if (toolName === "task_get") return offlineXacpxTaskGetPayload(parameters, checkpoint, unavailableReason);
    if (toolName === "peer_list") return offlineXacpxPeerListPayload(parameters, checkpoint, unavailableReason);
    if (toolName === "agent_message_get") return offlineXacpxMessageGetPayload(parameters, checkpoint, unavailableReason);
    return offlineXacpxPeerGetPayload(parameters, checkpoint, unavailableReason);
}

/**
Build a read-only fallback response from the retained coordinator journal when live XACPX execution is unavailable.
*/
export function buildOfflineXacpxReadOnlyResponse(
    id: unknown,
    toolName: string,
    arguments_: unknown,
    environment: Readonly<Record<string, string>> | undefined,
    unavailableReason: string
): JsonRecord | null {
    if (!XACPX_OFFLINE_READ_ONLY_TOOLS.has(toolName)) return null;
    const parameters = isRecord(arguments_) ? arguments_ : {};
    // activityOnly is an internal settlement gate for workspace switching/goals;
    // it must fail closed when no live owner exists.
    if (toolName === "task_list" && parameters.activityOnly === true) return null;
    const coordinatorSession = environment?.AUTODEV_XACPX_COORDINATOR_SESSION?.trim();
    const workspace = (environment?.AUTODEV_XACPX_WORKSPACE ?? environment?.AUTODEV_MCP_WORKSPACE)?.trim();
    if (!coordinatorSession || !workspace) return null;
    const journalRoot = xacpxJournalRootForEnvironment(environment);
    const checkpoint = readXacpxCoordinatorCheckpoint(journalRoot, coordinatorSession, workspace);
    if (!checkpoint || checkpoint === "unavailable") return null;
    const notice = `Live XACPX worker execution is currently unavailable (${unavailableReason}). Showing authoritative retained coordinator journal evidence; non-terminal statuses are unverified until a live worker resumes.`;
    const payload = offlineXacpxPayload(toolName, parameters, checkpoint, unavailableReason);
    return {
        jsonrpc: "2.0",
        id,
        result: {
            content: [{ type: "text", text: `${notice}\n${JSON.stringify(payload, null, 2)}` }],
            structuredContent: payload
        }
    };
}
