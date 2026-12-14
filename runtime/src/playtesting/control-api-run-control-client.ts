/**
MCP-side client for the single Runtime Control API run owner.
*/
import {
    assertWorkspaceVisualPlaytestTargetApproval,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    playtestEpisodeRecordId,
    PLAYTESTS_MAX_CROSS_SESSION_PACKET_SESSIONS,
    type PlaytestSessionReference,
    playtestVisualEpisodeRecordId
} from "@simulatorlife/autodev-core";

import { PLAYTEST_PROCESS_SESSION_HEADER } from "../control-api/playtesting-session-context.ts";
import { readRuntimeSecret } from "../shared/runtime-secrets.ts";
import { PlaytestSandboxApprovalError } from "./docker-sandbox.ts";
import {
    playtestActiveRunsOutputSchema,
    playtestCapabilitiesOutputSchema,
    playtestComparisonOutputSchema,
    playtestCrossSessionReviewPreparationOutputSchema,
    playtestRunCancellationOutputSchema,
    playtestRunRequestLookupOutputSchema,
    playtestRunStartedOutputSchema,
    playtestRunStatusOutputSchema
} from "./operation-output-schemas.ts";
import {
    PlaytestMcpAuthorizationError,
    PlaytestMcpConflictError,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    PlaytestMcpValidationError,
    type PlaytestAnalystPacketReference,
    type PlaytestAnalystReviewDispatch,
    type PlaytestAnalystReviewRun,
    type PlaytestAnalystReviewStatus,
    type PlaytestCrossSessionPacket,
    type PlaytestCrossSessionBudget,
    type PlaytestCrossSessionReceipt,
    type PlaytestRunCapabilities,
    type PlaytestRunControl,
    type PlaytestRunStatus
} from "./run-control.ts";

const PLAYTESTING_OPERATIONS_PATH = CONTROL_API_OPERATIONS_PATH + "/playtesting";
const ACTOR_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const CAPABILITY_REVISION_PATTERN = /^[a-f\d]{64}$/u;
const ASSIGNMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const EPISODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const PLAYTEST_CONTROL_ROLES = new Set(["playtester", "playtest-analyst", "validator", "root", "operator"]);
const CAPABILITY_READINESS_STATUSES: ReadonlySet<unknown> = new Set(["ready", "check-required", "unavailable"]);
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_ACTIVE_RUNS = 64;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface PlaytestControlApiRunClientOptions {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly actor: string;
    readonly sessionRole: "playtester" | "playtest-analyst" | "validator" | "root" | "operator";
    readonly fetcher?: typeof fetch;
}

function record(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
A session list is a 1:1 cover of its assignmentIds with distinct,
well-formed episode IDs, so a Console can link every assignment to exactly
one deterministic session without guessing or deduplicating.
*/
function parseSessionReferences(sessions: unknown): readonly PlaytestSessionReference[] | null {
    if (!Array.isArray(sessions)) return null;
    const seenAssignments = new Set<string>();
    const seenEpisodes = new Set<string>();
    const parsed: PlaytestSessionReference[] = [];
    for (const entry of sessions) {
        const value = record(entry);
        if (
            !value ||
            typeof value.assignmentId !== "string" ||
            !ASSIGNMENT_ID_PATTERN.test(value.assignmentId) ||
            typeof value.episodeId !== "string" ||
            !EPISODE_ID_PATTERN.test(value.episodeId) ||
            seenAssignments.has(value.assignmentId) ||
            seenEpisodes.has(value.episodeId)
        ) {
            return null;
        }
        seenAssignments.add(value.assignmentId);
        seenEpisodes.add(value.episodeId);
        parsed.push({
            assignmentId: value.assignmentId,
            episodeId: value.episodeId
        });
    }
    return parsed;
}

function areValidSessionReferences(sessions: unknown, assignmentIds: readonly string[]): sessions is readonly PlaytestSessionReference[] {
    const parsed = parseSessionReferences(sessions);
    if (!parsed || parsed.length !== assignmentIds.length) return false;
    const expected = new Set(assignmentIds);
    return expected.size === assignmentIds.length && parsed.every((entry) => expected.has(entry.assignmentId));
}

function areSessionReferencesMatchingLaunch(
    sessions: readonly PlaytestSessionReference[],
    mode: "adapter-accelerated" | "autonomous-visual" | "scripted-regression",
    batchId: string
): boolean {
    if (mode === "scripted-regression") return false;
    return sessions.every(
        ({ assignmentId, episodeId }) =>
            episodeId ===
            (mode === "autonomous-visual" ? playtestVisualEpisodeRecordId(batchId, assignmentId) : playtestEpisodeRecordId(batchId, assignmentId))
    );
}

function loopbackBaseUrl(value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new TypeError("Playtesting Control API URL is invalid.");
    }
    const host = url.hostname.toLowerCase();
    if (
        !["http:", "https:"].includes(url.protocol) ||
        !["127.0.0.1", "localhost", "[::1]", "::1"].includes(host) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== "/" && url.pathname !== "")
    ) {
        throw new TypeError("Playtesting Control API must use a loopback URL.");
    }
    return url.origin;
}

async function boundedJson(response: Response): Promise<unknown> {
    if (!response.body) throw new TypeError("Control API returned an empty response.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
            throw new TypeError("Control API run response exceeded its size bound.");
        }
        chunks.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function errorForResponse(status: number, value: unknown): Error {
    const details = record(record(value)?.error);
    const code = typeof details?.code === "string" ? details.code : "";
    const message = typeof details?.message === "string" ? details.message : "The Runtime Control API request failed.";
    if (status === 403 || code.includes("forbidden") || code.includes("operator_required")) {
        return new PlaytestMcpAuthorizationError(message);
    }
    if (code.includes("capability_revision_changed")) {
        return new PlaytestMcpValidationError(message);
    }
    if (code.includes("request_id_conflict")) {
        return new PlaytestMcpConflictError(message);
    }
    if (status === 400 || status === 404 || code.includes("invalid_request")) {
        return new PlaytestMcpValidationError(message);
    }
    if (status === 409 || code.includes("approval_changed")) {
        return new PlaytestSandboxApprovalError(message);
    }
    return new PlaytestMcpUnavailableError(message);
}

function sessionHeader(session: PlaytestMcpSession): string {
    const processSession = {
        workspaceId: session.workspaceId,
        role: session.role,
        actor: session.actor,
        ...(session.taskId !== undefined && { taskId: session.taskId }),
        ...(session.runId !== undefined && { runId: session.runId })
    };
    return Buffer.from(JSON.stringify(processSession), "utf8").toString("base64url");
}

/**
All run state lives in Runtime's authenticated Control API process. The MCP
server forwards only typed operations and its trusted host-bound session;
it does not create a second runner, scheduler, budget map, or cancellation
registry.
*/
export function createPlaytestControlApiRunClient(
    options: PlaytestControlApiRunClientOptions
): PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystPacketReference> {
    const baseUrl = loopbackBaseUrl(options.baseUrl);
    const token = options.serviceToken.trim();
    const actor = options.actor.trim();
    const sessionRole = options.sessionRole;
    if (!token || token.length > 4096 || !ACTOR_PATTERN.test(actor) || !PLAYTEST_CONTROL_ROLES.has(sessionRole)) {
        throw new TypeError("Playtesting Control API credentials are invalid.");
    }
    const fetcher = options.fetcher ?? fetch;

    async function request(method: "GET" | "POST", path: string, session: PlaytestMcpSession, body?: unknown, waitMs = 0): Promise<unknown> {
        if (session.role !== sessionRole) {
            throw new PlaytestMcpAuthorizationError("The MCP role does not match the scoped Playtesting Control API credential.");
        }
        let response: Response;
        try {
            response = await fetcher(new URL(path, baseUrl), {
                method,
                headers: {
                    authorization: "Bearer " + token,
                    "x-autodev-actor": actor,
                    [PLAYTEST_PROCESS_SESSION_HEADER]: sessionHeader(session),
                    ...(body !== undefined && { "content-type": "application/json" })
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
                signal: AbortSignal.timeout(Math.max(DEFAULT_REQUEST_TIMEOUT_MS, waitMs + 5000)),
                cache: "no-store"
            });
        } catch {
            throw new PlaytestMcpUnavailableError("The Runtime Playtesting Control API is unavailable.");
        }
        let payload: unknown;
        try {
            payload = await boundedJson(response);
        } catch {
            throw new PlaytestMcpUnavailableError("The Runtime Control API response is malformed or oversized.");
        }
        if (!response.ok) throw errorForResponse(response.status, payload);
        return payload;
    }

    return {
        /**
    Forwarded to the Runtime owner rather than computed here, so a Console
    reading cross-session analysis and an MCP caller reach the same
    eligibility, cap and receipt decisions.
    */
        async prepareCrossSessionReview(session, workspaceId, episodeIds) {
            if (episodeIds.length === 0 || episodeIds.length > PLAYTESTS_MAX_CROSS_SESSION_PACKET_SESSIONS) {
                throw new PlaytestMcpValidationError(
                    `Packet preparation requires 1-${String(PLAYTESTS_MAX_CROSS_SESSION_PACKET_SESSIONS)} distinct sessions.`
                );
            }
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/prepareCrossSessionReview", session, { workspaceId, episodeIds })
            );
            const parsed = playtestCrossSessionReviewPreparationOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.requested !== episodeIds.length) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid packet-preparation response.");
            }
            return {
                packets: parsed.data.packets as unknown as readonly PlaytestCrossSessionPacket[],
                receipts: parsed.data.receipts as readonly PlaytestCrossSessionReceipt[],
                budget: parsed.data.budget as readonly PlaytestCrossSessionBudget[]
            };
        },
        async listAnalystReviewRuns(session, workspaceId) {
            const query = new URLSearchParams({ workspaceId });
            const envelope = record(await request("GET", PLAYTESTING_OPERATIONS_PATH + "/listAnalystReviewRuns?" + query, session));
            const parsed = controlApiPlaytestingAnalysesResponseSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.workspaceId !== workspaceId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned invalid analyst review status.");
            }
            const runs = parsed.data.runs.map(({ analysisKind, requireFindings, ...run }) => ({
                ...run,
                ...(analysisKind !== undefined && { analysisKind }),
                ...(requireFindings !== undefined && { requireFindings })
            }));
            return {
                runs: runs as PlaytestAnalystReviewStatus["runs"],
                syntheses: parsed.data.syntheses
            };
        },
        async dispatchCrossSessionReview(session, workspaceId, episodeIds, requestOptions) {
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/dispatchCrossSessionReview", session, {
                    workspaceId,
                    episodeIds,
                    ...(requestOptions?.requireFindings !== undefined && { requireFindings: requestOptions.requireFindings })
                })
            );
            const parsed = controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(envelope?.data);
            if (
                envelope?.ok !== true ||
                !parsed.success ||
                parsed.data.schema !== CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID ||
                parsed.data.workspaceId !== workspaceId ||
                parsed.data.operation !== "dispatch" ||
                parsed.data.requested !== episodeIds.length
            ) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid analyst dispatch response.");
            }
            return {
                run: parsed.data.analysis as PlaytestAnalystReviewRun | null,
                packets: parsed.data.packets as readonly PlaytestAnalystPacketReference[],
                receipts: parsed.data.receipts as readonly PlaytestCrossSessionReceipt[],
                budget: parsed.data.budget as readonly PlaytestCrossSessionBudget[]
            };
        },
        async recordComparisonDecision(session, workspaceId, comparisonId, expectedVersion, disposition, reason) {
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/decideComparison", session, {
                    workspaceId,
                    comparisonId,
                    expectedVersion,
                    disposition,
                    reason
                })
            );
            const parsed = playtestComparisonOutputSchema.safeParse(envelope?.data);
            if (
                envelope?.ok !== true ||
                !parsed.success ||
                parsed.data.comparisonId !== comparisonId ||
                parsed.data.version !== expectedVersion + 1 ||
                parsed.data.ownerDecisionBy !== session.actor ||
                parsed.data.ownerDisposition !== disposition ||
                parsed.data.ownerDecisionReason !== reason
            ) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned a mismatched comparison-decision acknowledgement.");
            }
            return parsed.data;
        },
        async getCapabilities(session, workspaceId): Promise<PlaytestRunCapabilities> {
            const envelope = record(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/capabilities", session, { workspaceId }));
            const parsed = playtestCapabilitiesOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.workspaceId !== workspaceId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an incompatible playtest response.");
            }
            const response = parsed.data;
            const modes = record(response.modeReadiness);
            const requiredModes = ["adapter-accelerated", "autonomous-visual", "scripted-regression"] as const;
            if (
                !modes ||
                typeof response.capabilityRevision !== "string" ||
                !CAPABILITY_REVISION_PATTERN.test(response.capabilityRevision) ||
                requiredModes.some((mode) => {
                    const readiness = record(modes[mode]);
                    return !readiness || !CAPABILITY_READINESS_STATUSES.has(readiness.status) || !Array.isArray(readiness.reasons);
                })
            ) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned incomplete playtesting mode readiness.");
            }
            const visual = record(modes["autonomous-visual"]);
            if (!visual || (visual.targetStore !== "available" && visual.targetStore !== "unavailable") || !Array.isArray(visual.targets)) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned incomplete visual target readiness.");
            }
            const targetIds = new Set<string>();
            for (const targetReadiness of visual.targets) {
                const entry = record(targetReadiness);
                const target = entry?.target;
                try {
                    assertWorkspaceVisualPlaytestTargetApproval(target);
                } catch {
                    throw new PlaytestMcpUnavailableError("The Runtime Control API returned malformed visual target readiness.");
                }
                if (
                    !entry ||
                    target.workspaceId !== workspaceId ||
                    target.revokedAt !== null ||
                    targetIds.has(target.targetId) ||
                    (entry.eligibility !== "supported" && entry.eligibility !== "unsupported") ||
                    !Array.isArray(entry.reasons)
                ) {
                    throw new PlaytestMcpUnavailableError("The Runtime Control API returned mismatched visual target readiness.");
                }
                targetIds.add(target.targetId);
            }
            return response;
        },
        async startRun(session, requestBody) {
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/run", session, { launchRequest: requestBody })
            );
            const parsed = playtestRunStartedOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid batch acknowledgement.");
            }
            const response = parsed.data;
            if (
                response.assignmentIds.length !== response.assignmentCount ||
                new Set(response.assignmentIds).size !== response.assignmentIds.length ||
                response.assignmentIds.some((id) => !ASSIGNMENT_ID_PATTERN.test(id)) ||
                !areValidSessionReferences(response.sessions, response.assignmentIds) ||
                !areSessionReferencesMatchingLaunch(response.sessions, requestBody.mode, response.batchId)
            ) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid batch acknowledgement.");
            }
            return response;
        },
        async lookupRunByRequest(session, workspaceId, requestId) {
            if (!REQUEST_ID_PATTERN.test(requestId)) {
                throw new PlaytestMcpValidationError("requestId is invalid.");
            }
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/lookupRequest", session, { workspaceId, requestId })
            );
            const parsed = playtestRunRequestLookupOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.requestId !== requestId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid request-recovery receipt.");
            }
            if (parsed.data.assignmentIds.some((id) => !ASSIGNMENT_ID_PATTERN.test(id)) || !areValidSessionReferences(parsed.data.sessions, parsed.data.assignmentIds)) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid request-recovery receipt.");
            }
            return parsed.data;
        },
        async listActiveRuns(session, workspaceId) {
            const envelope = record(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/activeRuns", session, { workspaceId }));
            const parsed = playtestActiveRunsOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.runs.length > MAX_ACTIVE_RUNS) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an incompatible playtest response.");
            }
            const response = parsed.data;
            if (
                response.runs.length > MAX_ACTIVE_RUNS ||
                // Every entry now drives live progress rendering, so one malformed
                // status record fails the whole read rather than a partial view.
                response.runs.some(
                    (run) =>
                        typeof run.batchId !== "string" ||
                        run.batchId.length === 0 ||
                        typeof run.assignmentCount !== "number" ||
                        !Number.isSafeInteger(run.assignmentCount) ||
                        run.assignmentCount <= 0 ||
                        typeof run.createdAt !== "string" ||
                        !Array.isArray(run.sessions) ||
                        run.sessions.length !== run.assignmentCount ||
                        parseSessionReferences(run.sessions) === null ||
                        record(run.status) === null ||
                        typeof run.status.status !== "string"
                )
            ) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned invalid active-run data.");
            }
            return response.runs;
        },
        async cancelRun(session, workspaceId, batchId) {
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/cancel", session, { workspaceId, batchId })
            );
            const parsed = playtestRunCancellationOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.batchId !== batchId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid cancellation acknowledgement.");
            }
            return parsed.data;
        },
        async waitForRun(session, workspaceId, batchId, waitMs): Promise<PlaytestRunStatus> {
            const envelope = record(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/wait", session, { workspaceId, batchId, waitMs }, waitMs)
            );
            const parsed = playtestRunStatusOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.batchId !== batchId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned a mismatched run identifier.");
            }
            return parsed.data;
        }
    };
}

/**
Build the process client only when the secured local Control API is configured.
*/
export function playtestControlApiRunClientFromEnvironment(
    environment: NodeJS.ProcessEnv = process.env,
    fetcher?: typeof fetch
): (PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystPacketReference>) | null {
    const sessionRole = environment.AUTODEV_PLAYTEST_CONTROL_API_ROLE?.trim() ?? "";
    const configuredMcpRole = environment.AUTODEV_PLAYTEST_ROLE?.trim() ?? "";
    if (configuredMcpRole === "playtest-analyst") {
        if (sessionRole && sessionRole !== configuredMcpRole) {
            throw new PlaytestMcpUnavailableError("The configured Playtesting MCP role does not match its Control API session role.");
        }
        return null;
    }
    const configuredUrl = environment.AUTODEV_CONTROL_API_BASE_URL?.trim();
    const host = environment.AUTODEV_CONTROL_API_LISTEN_HOST?.trim();
    const port = environment.AUTODEV_CONTROL_API_LISTEN_PORT?.trim() || "4101";
    const baseUrl = configuredUrl || (host ? `http://${host}:${port}` : "");
    if (!baseUrl) {
        throw new PlaytestMcpUnavailableError("Configure the private Runtime Control API URL before enabling Playtesting MCP.");
    }
    const serviceToken =
        environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN?.trim() || readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", environment) || "";
    const actor = environment.AUTODEV_PLAYTEST_CONTROL_API_ACTOR?.trim() ?? "";
    if (configuredMcpRole !== sessionRole || !serviceToken || !actor || !PLAYTEST_CONTROL_ROLES.has(sessionRole)) {
        throw new PlaytestMcpUnavailableError("Configure the trusted Playtesting Control API credentials and actor.");
    }
    return createPlaytestControlApiRunClient({
        baseUrl,
        serviceToken,
        actor,
        sessionRole: sessionRole as PlaytestControlApiRunClientOptions["sessionRole"],
        ...(fetcher !== undefined && { fetcher })
    });
}
