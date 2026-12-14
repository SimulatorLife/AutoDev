import type { IncomingMessage, ServerResponse } from "node:http";

import { type ControlApiPlaytestingWindowResponse, hasControlCharacters, type PlaytestJsonValue } from "@simulatorlife/autodev-core";
import { ConfigRepository } from "@simulatorlife/autodev-data";
import { PlaytestRepository, PlaytestSourceUnavailableError as DataUnavailableError } from "@simulatorlife/autodev-data/playtesting";

import {
    PlaytestArtifactConfigError,
    PlaytestArtifactExpiredError,
    PlaytestArtifactFormatError,
    PlaytestArtifactIntegrityError,
    PlaytestArtifactMissingError,
    PlaytestArtifactNotAuthorizedError,
    PlaytestArtifactOversizedError,
    PlaytestArtifactStore,
    type PlaytestArtifactWindowReadResult,
    PLAYTESTS_ARTIFACT_MAX_WINDOW_BYTES
} from "../playtesting/artifact-store.ts";
import { errorBody, sendJson } from "../router/proxy.ts";

const CONTROL_PATH = "/control/playtesting/";
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const QUERY_VALUE_MAX_CHARS = 256;
const STEP_PATTERN = /^(0|[1-9]\d{0,5})$/u;
const WORKSPACE_ID_REQUIRED = "A valid workspaceId query parameter is required.";

/**
The default Playtesting repository, the schema initialization it shares, and
where that initialization stands. The state lives in one object so that
creating the repository is a property write rather than a module-level
rebinding.
*/
const defaultPlaytestingRepositoryState: {
    repository: PlaytestRepository | undefined;
    schema: Promise<PlaytestRepository> | undefined;
    schemaState: "idle" | "initializing" | "ready" | "unavailable";
} = {
    repository: undefined,
    schema: undefined,
    schemaState: "idle"
};

/**
Start the Data-owned schema initialization, sharing it with default reads.
*/
export function warmupDefaultPlaytestingRepository(): Promise<PlaytestRepository> {
    const repository = (defaultPlaytestingRepositoryState.repository ??= new PlaytestRepository());
    if (!defaultPlaytestingRepositoryState.schema) {
        defaultPlaytestingRepositoryState.schemaState = "initializing";
        defaultPlaytestingRepositoryState.schema = (async () => {
            try {
                await repository.ensureSchema();
                defaultPlaytestingRepositoryState.schemaState = "ready";
                return repository;
            } catch (error) {
                // A failed initialization must be retryable after the backend is repaired.
                defaultPlaytestingRepositoryState.schemaState = "unavailable";
                defaultPlaytestingRepositoryState.schema = undefined;
                throw error;
            }
        })();
    }
    return defaultPlaytestingRepositoryState.schema;
}

export function startDefaultPlaytestingRepositoryWarmup(): void {
    void warmupDefaultPlaytestingRepository().catch(() => undefined);
}

export function startDefaultPlaytestingRepositoryWarmupIfIdle(): void {
    if (defaultPlaytestingRepositoryState.schemaState === "idle") startDefaultPlaytestingRepositoryWarmup();
}

export function defaultPlaytestingRepositoryReadiness(): "initializing" | "ready" | "unavailable" {
    return defaultPlaytestingRepositoryState.schemaState === "ready"
        ? "ready"
        : defaultPlaytestingRepositoryState.schemaState === "unavailable"
          ? "unavailable"
          : "initializing";
}

/**
Initialize the Data-owned tables once before the Runtime's first default read.
*/
function getDefaultPlaytestingRepository(): Promise<PlaytestRepository> {
    return warmupDefaultPlaytestingRepository();
}

/**
The repository reads shared by Runtime-owned Playtesting operations.
*/
export type PlaytestingReadRepository = Pick<
    PlaytestRepository,
    | "listBatches"
    | "listFindings"
    | "listComparisons"
    | "listBenchmarks"
    | "listExperiments"
    | "listHumanStudies"
    | "getEpisode"
    | "getBatch"
>;

/**
The episode projection needed by the binary evidence transport.
*/
export type PlaytestingControlRepository = Pick<PlaytestRepository, "getEpisode">;

export interface PlaytestingControlApiOptions {
    readonly repositoryRoot?: string;
    readonly repository?: PlaytestingControlRepository;
    readonly readWorkspaceCatalog?: () => ReturnType<ConfigRepository["readWorkspaceCatalog"]>;
    readonly artifactStoreForWorkspace?: (workspaceId: string) => PlaytestArtifactStore;
}

export interface PlaytestingControlActor {
    readonly actor: string;
    readonly role: "viewer" | "operator";
}

interface ParsedRoute {
    readonly id: string;
    readonly windowId: string | null;
    readonly mediaId: string | null;
}

interface WindowRequest {
    readonly workspaceId: string;
    readonly startStep: number;
    readonly endStep: number;
}

function sendPlaytestingError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_playtesting_error", { code }), { "cache-control": "no-store" });
}

function decodeEntityId(value: string): string | null {
    let id: string;
    try {
        id = decodeURIComponent(value);
    } catch {
        return null;
    }
    return ENTITY_ID_PATTERN.test(id) ? id : null;
}

function routeFor(pathname: string): ParsedRoute | null {
    if (!pathname.startsWith(CONTROL_PATH)) return null;
    const parts = pathname.slice(CONTROL_PATH.length).split("/");
    if (parts.length === 4 && parts[0] === "episodes" && parts[1] && (parts[2] === "windows" || parts[2] === "media") && parts[3]) {
        const id = decodeEntityId(parts[1]);
        const assetId = decodeEntityId(parts[3]);
        if (id === null || assetId === null) return null;
        return parts[2] === "windows"
            ? { id, windowId: assetId, mediaId: null }
            : { id, windowId: null, mediaId: assetId };
    }
    return null;
}

function oneValue(parameters: URLSearchParams, key: string, maximum = QUERY_VALUE_MAX_CHARS): string | undefined {
    const values = parameters.getAll(key);
    if (values.length > 1) throw new TypeError(`Duplicate '${key}' query parameter.`);
    const value = values[0]?.trim();
    if (value !== undefined && (value.length === 0 || value.length > maximum || hasControlCharacters(value))) {
        throw new TypeError(`Invalid '${key}' query parameter.`);
    }
    return value;
}

function episodeDetailWorkspace(parameters: URLSearchParams): string {
    for (const key of parameters.keys()) {
        if (key !== "workspaceId") throw new TypeError(`Unknown '${key}' query parameter.`);
    }
    const workspaceId = oneValue(parameters, "workspaceId");
    if (!workspaceId || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new TypeError(WORKSPACE_ID_REQUIRED);
    }
    return workspaceId;
}

function requestParameters(request: IncomingMessage, pathname: string): { readonly pathname: string; readonly params: URLSearchParams } {
    const url = new URL(request.url ?? pathname, "http://127.0.0.1");
    return { pathname: url.pathname, params: url.searchParams };
}

export function doesWorkspaceExist(workspaceId: string, catalog: ReturnType<ConfigRepository["readWorkspaceCatalog"]>): boolean {
    return catalog.status === "valid" && catalog.workspaces.some((workspace) => workspace.id === workspaceId);
}

function windowRequest(parameters: URLSearchParams): WindowRequest {
    for (const key of parameters.keys()) {
        if (!["workspaceId", "startStep", "endStep"].includes(key)) {
            throw new TypeError(`Unknown '${key}' query parameter.`);
        }
    }
    const workspaceId = oneValue(parameters, "workspaceId");
    if (!workspaceId || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new TypeError(WORKSPACE_ID_REQUIRED);
    }
    const startText = oneValue(parameters, "startStep");
    const endText = oneValue(parameters, "endStep");
    if (startText === undefined || endText === undefined || !STEP_PATTERN.test(startText) || !STEP_PATTERN.test(endText)) {
        throw new TypeError("A bounded startStep/endStep range is required.");
    }
    const startStep = Number(startText);
    const endStep = Number(endText);
    if (!Number.isSafeInteger(startStep) || !Number.isSafeInteger(endStep) || endStep < startStep || endStep - startStep > 4095) {
        throw new TypeError("Step range must be ordered and no wider than 4096 steps.");
    }
    return { workspaceId, startStep, endStep };
}

function didRespondQueryFailure(response: ServerResponse, error: unknown): true {
    sendPlaytestingError(
        response,
        400,
        "autodev_control_playtesting_invalid_query",
        error instanceof Error ? error.message : "Playtesting query is invalid."
    );
    return true;
}

function entryStep(value: unknown): number | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (Number.isSafeInteger(record.step) && (record.step as number) >= 0) {
        return record.step as number;
    }
    const event = record.event;
    if (
        typeof event === "object" &&
        event !== null &&
        !Array.isArray(event) &&
        Number.isSafeInteger((event as Record<string, unknown>).step) &&
        ((event as Record<string, unknown>).step as number) >= 0
    ) {
        return (event as Record<string, unknown>).step as number;
    }
    return null;
}

function parseWindowEntries(
    result: PlaytestArtifactWindowReadResult,
    startStep: number,
    endStep: number
): {
    readonly entries: readonly PlaytestJsonValue[];
    readonly omitted: number;
} {
    let text: string;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
    } catch {
        throw new PlaytestArtifactFormatError("Stored evidence is not valid UTF-8.");
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    const entries: PlaytestJsonValue[] = [];
    for (const line of lines) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            throw new PlaytestArtifactFormatError("Stored evidence contains an invalid JSON line.");
        }
        const step = entryStep(parsed);
        if (step !== null && step >= startStep && step <= endStep) {
            entries.push(parsed as PlaytestJsonValue);
        }
    }
    return { entries, omitted: lines.length - entries.length };
}

async function readEpisodeWindow(
    repository: PlaytestingControlRepository,
    route: ParsedRoute,
    query: WindowRequest,
    artifactStoreForWorkspace: (workspaceId: string) => PlaytestArtifactStore
): Promise<ControlApiPlaytestingWindowResponse | null> {
    const episodeId = route.id;
    const artifactId = route.windowId;
    if (artifactId === null) return null;
    const episode = await repository.getEpisode(query.workspaceId, episodeId);
    if (episode === null || episode.trace?.id !== artifactId) return null;
    const store = artifactStoreForWorkspace(query.workspaceId);
    if (store.boundWorkspaceId() !== query.workspaceId) return null;
    const reference = store.referenceForId(artifactId);
    if (reference === null) return null;
    const window = store.readWindow(reference);
    const parsed = parseWindowEntries(window, query.startStep, query.endStep);
    const response: ControlApiPlaytestingWindowResponse = {
        schema: "autodev-control-playtesting-window-v1",
        workspaceId: query.workspaceId,
        episodeId,
        artifactId,
        sha256: window.reference.sha256,
        mediaType: window.reference.mediaType,
        startStep: query.startStep,
        endStep: query.endStep,
        sourceLineCount: window.lineCount,
        omittedLineCount: parsed.omitted,
        entries: parsed.entries
    };
    const responseBytes = Buffer.byteLength(JSON.stringify(response), "utf8");
    if (responseBytes > PLAYTESTS_ARTIFACT_MAX_WINDOW_BYTES) {
        throw new PlaytestArtifactOversizedError("window", responseBytes);
    }
    return response;
}

const FRAME_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const MAX_CONSOLE_FRAME_BYTES = 8 * 1024 * 1024;

function doesMatchImageSignature(mediaType: string, bytes: Uint8Array): boolean {
    if (mediaType === "image/png") {
        return Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    if (mediaType === "image/jpeg") {
        return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    }
    if (mediaType === "image/gif") {
        const header = bytes.length >= 6 ? Buffer.from(bytes.subarray(0, 6)).toString("ascii") : "";
        return header === "GIF87a" || header === "GIF89a";
    }
    return (
        mediaType === "image/webp" &&
        bytes.length >= 12 &&
        Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
        Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
    );
}

async function readEpisodeFrame(
    repository: PlaytestingControlRepository,
    route: ParsedRoute,
    workspaceId: string,
    artifactStoreForWorkspace: (workspaceId: string) => PlaytestArtifactStore
): Promise<{ readonly mediaType: string; readonly bytes: Uint8Array } | null> {
    const episodeId = route.id;
    const mediaId = route.mediaId;
    if (mediaId === null) return null;
    const episode = await repository.getEpisode(workspaceId, episodeId);
    const isEpisodeMedia =
        episode !== null &&
        (episode.frames.some((frame) => frame.id === mediaId) || (episode.highlightClips?.some((clip) => clip.id === mediaId) ?? false));
    if (!isEpisodeMedia) {
        return null;
    }
    const store = artifactStoreForWorkspace(workspaceId);
    if (store.boundWorkspaceId() !== workspaceId) return null;
    const reference = store.referenceForId(mediaId);
    if (reference === null) return null;
    if (!(FRAME_MEDIA_TYPES as readonly string[]).includes(reference.mediaType)) {
        throw new PlaytestArtifactFormatError("Frame media type is not supported for browser display.");
    }
    const artifact = store.readArtifact(reference);
    if (artifact.bytes.byteLength > MAX_CONSOLE_FRAME_BYTES) {
        throw new PlaytestArtifactOversizedError("blob", artifact.bytes.byteLength);
    }
    if (!doesMatchImageSignature(reference.mediaType, artifact.bytes)) {
        throw new PlaytestArtifactIntegrityError(mediaId, reference.sha256, "invalid-image-signature");
    }
    return { mediaType: reference.mediaType, bytes: artifact.bytes };
}

function sendFrame(response: ServerResponse, frame: { readonly mediaType: string; readonly bytes: Uint8Array }): void {
    response.writeHead(200, {
        "content-type": frame.mediaType,
        "content-length": frame.bytes.byteLength,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox"
    });
    response.end(Buffer.from(frame.bytes));
}

function readDataResponse(
    repository: PlaytestingControlRepository,
    route: ParsedRoute,
    query: WindowRequest | { readonly workspaceId: string },
    artifactStoreForWorkspace: (workspaceId: string) => PlaytestArtifactStore
): Promise<ControlApiPlaytestingWindowResponse | null> {
    if (route.windowId !== null && "startStep" in query) {
        return readEpisodeWindow(repository, route, query, artifactStoreForWorkspace);
    }
    return Promise.resolve(null);
}

function isDataUnavailable(error: unknown): error is Error {
    return error instanceof DataUnavailableError;
}

function didRespondDataFailure(response: ServerResponse, error: unknown): boolean {
    if (isDataUnavailable(error)) {
        sendPlaytestingError(response, 503, "autodev_control_playtesting_source_unavailable", "The Playtesting data source is unavailable.");
        return true;
    }
    if (error instanceof PlaytestArtifactExpiredError) {
        sendPlaytestingError(response, 410, "autodev_control_playtesting_artifact_expired", "The selected evidence window has expired.");
        return true;
    }
    if (error instanceof PlaytestArtifactMissingError || error instanceof PlaytestArtifactNotAuthorizedError) {
        sendPlaytestingError(response, 404, "autodev_control_playtesting_artifact_not_found", "The selected evidence window is unavailable.");
        return true;
    }
    if (
        error instanceof PlaytestArtifactIntegrityError ||
        error instanceof PlaytestArtifactConfigError ||
        error instanceof PlaytestArtifactFormatError
    ) {
        sendPlaytestingError(
            response,
            503,
            "autodev_control_playtesting_artifact_corrupted",
            "The selected evidence window failed integrity or format verification."
        );
        return true;
    }
    if (error instanceof PlaytestArtifactOversizedError) {
        sendPlaytestingError(response, 413, "autodev_control_playtesting_window_too_large", "Request a narrower episode window.");
        return true;
    }
    return false;
}

type EpisodeRequest = WindowRequest | { readonly workspaceId: string };

function playtestingReadQuery(
    response: ServerResponse,
    route: ParsedRoute,
    parameters: URLSearchParams,
    options: PlaytestingControlApiOptions
): EpisodeRequest | null {
    let query: EpisodeRequest;
    try {
        if (route.windowId !== null) {
            query = windowRequest(parameters);
        } else if (route.mediaId !== null) {
            query = { workspaceId: episodeDetailWorkspace(parameters) };
        } else {
            return null;
        }
    } catch (error) {
        didRespondQueryFailure(response, error);
        return null;
    }

    const readWorkspaceCatalog = options.readWorkspaceCatalog ?? (() => new ConfigRepository(options.repositoryRoot).readWorkspaceCatalog());
    const catalog = readWorkspaceCatalog();
    if (catalog.status !== "valid") {
        sendPlaytestingError(
            response,
            503,
            "autodev_control_playtesting_workspace_catalog_unavailable",
            "The canonical workspace catalog is unavailable."
        );
        return null;
    }
    if (!doesWorkspaceExist(query.workspaceId, catalog)) {
        sendPlaytestingError(response, 404, "autodev_control_playtesting_workspace_not_found", "The requested workspace was not found.");
        return null;
    }
    return query;
}

function isDefaultRepositoryReadyForRead(response: ServerResponse, options: PlaytestingControlApiOptions): boolean {
    if (options.repository !== undefined) return true;
    if (defaultPlaytestingRepositoryState.schemaState === "idle") {
        startDefaultPlaytestingRepositoryWarmup();
    }
    const readiness = defaultPlaytestingRepositoryReadiness();
    if (readiness === "ready") return true;
    if (readiness === "initializing") response.setHeader("retry-after", "1");
    sendPlaytestingError(
        response,
        503,
        readiness === "initializing" ? "autodev_control_playtesting_source_initializing" : "autodev_control_playtesting_source_unavailable",
        readiness === "initializing"
            ? "The Playtesting Data schema is initializing. Readiness can be checked without waiting for schema creation."
            : "The Playtesting Data source is unavailable."
    );
    return false;
}

async function didServePlaytestingResourceRead(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: PlaytestingControlActor,
    options: PlaytestingControlApiOptions
): Promise<boolean> {
    const route = routeFor(pathname);
    if (route === null) {
        sendPlaytestingError(response, 404, "autodev_control_playtesting_unknown_path", "Unknown Playtesting resource path.");
        return true;
    }
    if ((request.method ?? "GET") !== "GET") {
        request.resume();
        response.setHeader("allow", "GET");
        sendPlaytestingError(response, 405, "autodev_control_playtesting_read_only", "Playtesting reads accept GET only.");
        return true;
    }
    if (actor.role !== "viewer" && actor.role !== "operator") {
        sendPlaytestingError(response, 403, "autodev_control_playtesting_forbidden", "Playtesting read access is not authorized.");
        return true;
    }
    const parsed = requestParameters(request, pathname);
    const query = playtestingReadQuery(response, route, parsed.params, options);
    if (query === null || !isDefaultRepositoryReadyForRead(response, options)) {
        return true;
    }

    const artifactStoreForWorkspace = options.artifactStoreForWorkspace ?? ((workspaceId: string) => new PlaytestArtifactStore({ workspaceId }));
    try {
        const repository = options.repository ?? (await getDefaultPlaytestingRepository());
        if (route.mediaId !== null) {
            const frame = await readEpisodeFrame(repository, route, query.workspaceId, artifactStoreForWorkspace);
            if (frame === null) {
                sendPlaytestingError(
                    response,
                    404,
                    "autodev_control_playtesting_frame_not_found",
                    "The selected frame is not linked to this episode."
                );
                return true;
            }
            sendFrame(response, frame);
            return true;
        }
        const body = await readDataResponse(repository, route, query, artifactStoreForWorkspace);
        if (body === null) {
            sendPlaytestingError(response, 404, "autodev_control_playtesting_episode_not_found", "The requested episode was not found.");
            return true;
        }
        sendJson(response, 200, body, { "cache-control": "no-store" });
        return true;
    } catch (error) {
        if (didRespondDataFailure(response, error)) return true;
        throw error;
    }
}

/**
Authenticated, workspace-scoped Playtesting read API.
*/
export function didHandlePlaytestingControlApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: PlaytestingControlActor,
    options: PlaytestingControlApiOptions = {}
): Promise<boolean> {
    const parsed = requestParameters(request, pathname);
    if (!parsed.pathname.startsWith(CONTROL_PATH)) return Promise.resolve(false);
    return didServePlaytestingResourceRead(request, response, parsed.pathname, actor, options);
}
