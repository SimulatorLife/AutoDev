/**
Playtesting-owned typed ClickHouse repository.

Reuses resolveOpenLitClickHouseConnection and Data's existing
runParameterizedClickHouseStatement transport. Persists workspace-scoped
launch intents, batches, episode summary/version rows, findings, discovery
reviews and human-study summaries. Large JSONL/frames never
land here; episode rows retain only bounded content-hash manifests/opaque
refs into Runtime-owned artifact storage.

Every filtered list applies its filters at ClickHouse before pagination;
every count is the full matching population, not the loaded page. Every
read throws PlaytestSourceUnavailableError on an unreachable, malformed or
non-JSON ClickHouse response rather than returning an empty collection or
a zero count.
*/

import {
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES,
    type HumanPlaytestStudy,
    isRecord,
    type PlaytestBatch,
    type PlaytestBenchmark,
    type PlaytestComparison,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestExperiment,
    type PlaytestFinding,
    SHA256_PATTERN
} from "@simulatorlife/autodev-core";

import { type ClickHouseParameterValue, runParameterizedClickHouseStatement } from "../clickhouse/clickhouse-client.ts";
import { type OpenLitClickHouseOptions, resolveOpenLitClickHouseConnection } from "../openlit/clickhouse-config.ts";
import {
    ensurePlaytestSchema,
    PLAYTEST_BATCHES_TABLE,
    PLAYTEST_BUILD_COMPARISONS_TABLE,
    PLAYTEST_EPISODES_TABLE,
    PLAYTEST_FINDINGS_TABLE,
    PLAYTEST_FROZEN_BENCHMARKS_TABLE,
    PLAYTEST_HUMAN_STUDIES_TABLE,
    PLAYTEST_HUMAN_SUMMARIES_TABLE,
    PLAYTEST_LAUNCH_INTENTS_TABLE,
    PLAYTEST_PROMOTABLE_BATCH_SCHEMAS,
    PLAYTEST_PROMOTABLE_EPISODE_SCHEMAS,
    PLAYTEST_PROMOTABLE_REVIEW_SCHEMAS,
    PLAYTEST_REGISTERED_EXPERIMENTS_TABLE,
    PLAYTEST_REVIEWS_TABLE,
    storedSchemaIn
} from "./clickhouse-schema.ts";
import { decodePlaytestCursor, encodePlaytestCursor } from "./cursor.ts";
import { PlaytestRevisionConflictError, PlaytestSourceUnavailableError } from "./errors.ts";
import {
    appendCursorClause,
    type BoundWhereClause,
    buildBatchWhereClause,
    buildEpisodeWhereClause,
    buildFindingWhereClause,
    buildHumanStudyWhereClause,
    joinWhereClauses
} from "./query-filters.ts";
import {
    clickHouseDateTimeAsIso,
    decodeBatch,
    decodeBenchmark,
    decodeComparison,
    decodeDiscoveryReview,
    decodeEpisode,
    decodeExperiment,
    decodeFinding,
    decodeHumanStudy,
    decodeHumanSummary,
    decodeReviewSummary,
    encodeBatch,
    encodeBenchmark,
    encodeComparison,
    encodeDiscoveryReview,
    encodeEpisode,
    encodeExperiment,
    encodeFinding,
    encodeHumanStudy,
    encodeHumanSummary,
    promoteStoredBatch,
    promoteStoredDiscoveryReview,
    promoteStoredEpisode,
    promoteStoredHumanStudy,
    promoteStoredHumanSummary,
    toClickHouseDateTime
} from "./row-codec.ts";
import type {
    PlaytestBatchFilter,
    PlaytestEpisodeFilter,
    PlaytestEpisodeFindingCount,
    PlaytestFindingFilter,
    PlaytestHumanAggregateRecord,
    PlaytestHumanStudyFilter,
    PlaytestHumanValidationSummary,
    PlaytestLaunchIntent,
    PlaytestPage,
    PlaytestReviewListFilter,
    PlaytestReviewSummary
} from "./types.ts";

/**
The most rows one list read will return, whatever the caller asks for.
*/
const MAX_PLAYTEST_PAGE_SIZE = 500;
const DEFAULT_PLAYTEST_PAGE_SIZE = 50;
const STORED_ROW_PROMOTION_PAGE_SIZE = 100;
const LINE_BREAK_PATTERN = /\r?\n/u;
const COUNT_PATTERN = /^\d+$/u;
const WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;
const ACTOR_ID_PATTERN = /^[A-Za-z0-9@._:+-]{1,256}$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const BATCH_ID_PATTERN = /^batch-[A-Za-z0-9._:-]{1,128}$/u;
const SMALL_CELL_SUPPRESSION_THRESHOLD = 5;
const WORKSPACE_ID_PREDICATE = "workspace_id = {workspaceId:String}";

export interface PlaytestRepositoryOptions extends OpenLitClickHouseOptions {
    readonly fetchImpl?: typeof fetch;
}

export interface PlaytestListOptions {
    readonly cursor?: string;
    readonly limit?: number;
}

interface LatestVersionWhere {
    readonly innerWhere: string;
    readonly outerClauses: readonly string[];
    readonly params: Record<string, ClickHouseParameterValue>;
}

interface StoredRowPromotion {
    readonly table: string;
    /**
  Matches only the retired shape being promoted, never a current or later row.
  */
    readonly stalePredicate: string;
    readonly orderBy: string;
    readonly promote: (row: Record<string, unknown>) => object | null;
}

interface LatestVersionPageOptions<T> {
    readonly listOptions: PlaytestListOptions;
    readonly table: string;
    readonly selectColumns: string;
    readonly partitionBy: string;
    readonly idColumn: string;
    readonly cursorId: (record: T) => string;
    readonly getWhere: () => LatestVersionWhere;
    readonly decode: (row: Record<string, unknown>) => T;
}

function latestVersionWhere(filter: BoundWhereClause): LatestVersionWhere {
    return {
        innerWhere: WORKSPACE_ID_PREDICATE,
        outerClauses: filter.clauses.slice(1),
        params: filter.params
    };
}

function clampLimit(limit: number | undefined): number {
    const requested = limit ?? DEFAULT_PLAYTEST_PAGE_SIZE;
    return Math.max(1, Math.min(requested, MAX_PLAYTEST_PAGE_SIZE));
}

function parseNdjsonLines(text: string): readonly Record<string, unknown>[] {
    const lines = text
        .split(LINE_BREAK_PATTERN)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    return lines.map((line) => {
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch (error) {
            throw new PlaytestSourceUnavailableError("ClickHouse returned a non-JSON row", error);
        }
        if (!isRecord(parsed)) {
            throw new PlaytestSourceUnavailableError("ClickHouse row did not decode to an object");
        }
        return parsed;
    });
}

function parseTotalCount(text: string): number {
    const row = parseNdjsonLines(text)[0];
    if (row === undefined) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned no population count row");
    }
    const total = row.total;
    if (typeof total !== "string" || !COUNT_PATTERN.test(total)) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned an unparsable population count");
    }
    const numericTotal = Number(total);
    if (!Number.isSafeInteger(numericTotal)) {
        throw new PlaytestSourceUnavailableError("ClickHouse population count exceeds the safe integer range");
    }
    return numericTotal;
}

function assertPlaytestLaunchIntent(intent: PlaytestLaunchIntent): void {
    if (
        !WORKSPACE_ID_PATTERN.test(intent.workspaceId) ||
        !ACTOR_ID_PATTERN.test(intent.actorId) ||
        !REQUEST_ID_PATTERN.test(intent.requestId) ||
        !SHA256_PATTERN.test(intent.launchIntentHash) ||
        !BATCH_ID_PATTERN.test(intent.batchId) ||
        !Number.isSafeInteger(intent.assignmentCount) ||
        intent.assignmentCount < 1 ||
        intent.assignmentCount > 1000 ||
        !Number.isFinite(Date.parse(intent.createdAt)) ||
        !Number.isFinite(Date.parse(intent.expiresAt)) ||
        Date.parse(intent.expiresAt) <= Date.parse(intent.createdAt)
    ) {
        throw new TypeError("Playtest launch intent identity is invalid.");
    }
}

function decodeLaunchIntent(row: Readonly<Record<string, unknown>>): PlaytestLaunchIntent {
    const rawCount = row.assignment_count;
    const assignmentCount =
        typeof rawCount === "number" ? rawCount : typeof rawCount === "string" && COUNT_PATTERN.test(rawCount) ? Number(rawCount) : NaN;
    const intent: PlaytestLaunchIntent = {
        workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : "",
        actorId: typeof row.actor_id === "string" ? row.actor_id : "",
        requestId: typeof row.request_id === "string" ? row.request_id : "",
        launchIntentHash: typeof row.launch_intent_hash === "string" ? row.launch_intent_hash : "",
        batchId: typeof row.batch_id === "string" ? row.batch_id : "",
        assignmentCount,
        createdAt: clickHouseDateTimeAsIso(row.created_at),
        expiresAt: clickHouseDateTimeAsIso(row.expires_at)
    };
    try {
        assertPlaytestLaunchIntent(intent);
    } catch (error) {
        throw new PlaytestSourceUnavailableError("ClickHouse returned an invalid launch-intent record.", error);
    }
    return intent;
}

/**
Fixed-fragment WHERE clauses for the persisted-review list. The workspace
scope is applied inside the version fold; the episode filter is applied
after the fold, exactly like every other Playtesting list.
*/
interface ReviewWhereClause {
    readonly innerClauses: readonly string[];
    readonly outerClauses: readonly string[];
    readonly params: Record<string, ClickHouseParameterValue>;
}

function buildReviewWhereClause(filter: PlaytestReviewListFilter): ReviewWhereClause {
    if (filter.workspaceId.trim().length === 0) {
        throw new TypeError("workspaceId is required for every Playtesting query");
    }
    const parameters: Record<string, ClickHouseParameterValue> = {
        workspaceId: filter.workspaceId
    };
    const innerClauses: string[] = [WORKSPACE_ID_PREDICATE];
    const outerClauses: string[] = [];
    if (filter.episodeId !== undefined) {
        outerClauses.push("has(episode_ids, {episodeId:String})");
        parameters.episodeId = filter.episodeId;
    }
    return { innerClauses, outerClauses, params: parameters };
}

/**
Typed ClickHouse repository for Playtesting launch receipts, batches,
episodes, findings, discovery reviews and human-study summaries. One owner of the Playtesting schema and every
query/pagination/count path against it.
*/
export class PlaytestRepository {
    private readonly options: OpenLitClickHouseOptions;
    private readonly fetchImpl: typeof fetch;

    constructor(options: PlaytestRepositoryOptions = {}) {
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    }

    /**
  Read every stored row that matches the retired shape, one page at a
  time, as its promoted current-contract row.

  A row that cannot satisfy the current contract stops the promotion, so
  stored visual or human evidence is never dropped silently.
  */
    private async *promotedRowPages(promotion: StoredRowPromotion): AsyncGenerator<readonly object[]> {
        for (let offset = 0; ; offset += STORED_ROW_PROMOTION_PAGE_SIZE) {
            const rows = parseNdjsonLines(
                // eslint-disable-next-line no-await-in-loop -- pages are read one at a time so history never has to fit in memory.
                await this.execute(
                    `SELECT * FROM ${promotion.table} WHERE ${promotion.stalePredicate} ORDER BY ${promotion.orderBy} ` +
                        "LIMIT {limit:UInt32} OFFSET {offset:UInt64} FORMAT JSONEachRow",
                    { limit: STORED_ROW_PROMOTION_PAGE_SIZE, offset }
                )
            );
            if (rows.length === 0) return;
            yield rows.map((row) => {
                const promoted = promotion.promote(row);
                if (promoted === null) {
                    const key = promotion.orderBy
                        .split(", ")
                        .map((column) => String(row[column]))
                        .join("/");
                    throw new PlaytestSourceUnavailableError(
                        `${promotion.table} row ${key} does not satisfy the current contract; nothing was deleted`
                    );
                }
                return promoted;
            });
        }
    }

    /**
  Promote the rows stored under a retired schema before
  Runtime exposes reads. The first pass checks every stale row; only then
  are the promoted rows appended and the stale ones deleted, so a refused
  row leaves the table unchanged. Promoted rows never match the predicate,
  which keeps the paging stable and makes a rerun a no-op.
  */
    private async promoteStoredRows(promotion: StoredRowPromotion): Promise<void> {
        let staleRows = 0;
        for await (const page of this.promotedRowPages(promotion)) staleRows += page.length;
        if (staleRows === 0) return;
        for await (const page of this.promotedRowPages(promotion)) {
            await this.execute(`INSERT INTO ${promotion.table} FORMAT JSONEachRow`, {}, page.map((row) => JSON.stringify(row)).join("\n") + "\n");
        }
        await this.execute(`DELETE FROM ${promotion.table} WHERE ${promotion.stalePredicate}`, {});
    }

    private resolveHumanValidationSummary(rawRow: Record<string, unknown> | undefined): PlaytestHumanValidationSummary | null {
        // Missing rows and tombstones in either source are not retained summaries.
        if (rawRow === undefined || Number(rawRow.is_tombstone) === 1) return null;
        const payload = decodeHumanSummary(rawRow);
        if (payload.isTombstone) return null;

        if (payload.retainedParticipants < SMALL_CELL_SUPPRESSION_THRESHOLD) {
            // Small-cell privacy: suppressed state with NO exact counts, means, or distributions
            return {
                workspaceId: payload.workspaceId,
                studyId: payload.studyId,
                revision: payload.revision,
                buildSha: payload.buildSha ?? null,
                instrument: payload.instrument,
                measurementVersion: payload.measurementVersion,
                suppressionState: "suppressed",
                suppressionReason: "small-cell-privacy-retained-participants-under-5",
                createdAt: payload.createdAt
            };
        }

        return {
            workspaceId: payload.workspaceId,
            studyId: payload.studyId,
            revision: payload.revision,
            buildSha: payload.buildSha ?? null,
            instrument: payload.instrument,
            measurementVersion: payload.measurementVersion,
            suppressionState: "unsuppressed",
            retainedParticipants: payload.retainedParticipants,
            items: payload.items,
            createdAt: payload.createdAt
        };
    }
    private resolveEndpoint(): string {
        return resolveOpenLitClickHouseConnection(this.options).endpoint;
    }

    private async execute(
        query: string,
        parameters: Readonly<Record<string, ClickHouseParameterValue>>,
        body?: string,
        settings?: Readonly<Record<string, string>>
    ): Promise<string> {
        try {
            return await runParameterizedClickHouseStatement(this.resolveEndpoint(), query, parameters, {
                fetchImpl: this.fetchImpl,
                ...(body !== undefined && { body }),
                ...(settings !== undefined && { settings })
            });
        } catch (error) {
            if (error instanceof PlaytestSourceUnavailableError) throw error;
            throw new PlaytestSourceUnavailableError("ClickHouse request failed", error);
        }
    }

    private async listLatestVersionPage<T>(options: LatestVersionPageOptions<T>): Promise<PlaytestPage<T>> {
        const limit = clampLimit(options.listOptions.limit);
        const cursor = decodePlaytestCursor(options.listOptions.cursor);
        const where = options.getWhere();
        const outerWhere = appendCursorClause(
            {
                clauses: ["rn = 1", ...where.outerClauses],
                params: where.params
            },
            cursor,
            "created_at",
            options.idColumn
        );
        const latestVersionsQuery =
            `SELECT *, row_number() OVER (PARTITION BY ${options.partitionBy} ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn ` +
            `FROM ${options.table} WHERE ${where.innerWhere}`;
        const selectQuery =
            `SELECT ${options.selectColumns} FROM (` +
            `${latestVersionsQuery}) WHERE ${joinWhereClauses(outerWhere)} ORDER BY created_at DESC, ${options.idColumn} DESC ` +
            `LIMIT {limit:UInt32} FORMAT JSONEachRow`;
        const countQuery =
            `SELECT count() AS total FROM (${latestVersionsQuery}) WHERE rn = 1 AND ` +
            `${where.outerClauses.length > 0 ? where.outerClauses.join(" AND ") : "1 = 1"} FORMAT JSONEachRow`;

        const [rowsText, countText] = await Promise.all([
            this.execute(selectQuery, { ...outerWhere.params, limit }),
            this.execute(countQuery, where.params)
        ]);

        const rawRows = parseNdjsonLines(rowsText);
        const rows = rawRows.map(options.decode);
        const total = parseTotalCount(countText);
        const nextCursor =
            rows.length === limit && rows.length > 0
                ? encodePlaytestCursor({
                      orderedAt: String(rawRows.at(-1)!.created_at),
                      tiebreakId: options.cursorId(rows.at(-1)!)
                  })
                : null;
        return { rows, total, nextCursor };
    }

    /**
  Store one revision of a record in a revisioned table, so that of
  writers racing for the same workspace, id and revision exactly one row is
  kept. The insert carries a deduplication token naming that revision and the
  table keeps a deduplication window, so ClickHouse drops every later insert
  of it (a retried insert of the same row included). The stored revision is
  then read back: if it is not the row this writer sent, another request
  stored it first and this write is refused.
  */
    private async insertRevision(table: string, idColumn: string, row: Record<string, unknown>): Promise<void> {
        const workspaceId = row.workspace_id as string;
        const id = row[idColumn] as string;
        const version = row.version as number;
        await this.execute(`INSERT INTO ${table} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n", {
            insert_deduplication_token: JSON.stringify([table, workspaceId, id, version])
        });
        const stored = await this.latestRow(table, idColumn, workspaceId, id, version);
        if (stored?.payload_json !== row.payload_json) throw new PlaytestRevisionConflictError(table, id, version);
    }

    /**
  The latest stored row of one record in a versioned table, or null.
  */
    private async latestRow(
        table: string,
        idColumn: string,
        workspaceId: string,
        id: string,
        version?: number
    ): Promise<Record<string, unknown> | null> {
        const versionClause = version === undefined ? "" : " AND version = {version:UInt32}";
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, ${idColumn} ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${table}
        WHERE workspace_id = {workspaceId:String} AND ${idColumn} = {id:String}${versionClause}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, id, ...(version !== undefined && { version }) }
        );
        return parseNdjsonLines(text)[0] ?? null;
    }

    private workspacePage<T>(
        table: string,
        idColumn: string,
        workspaceId: string,
        listOptions: PlaytestListOptions,
        cursorId: (record: T) => string,
        decode: (row: Record<string, unknown>) => T
    ) {
        if (!WORKSPACE_ID_PATTERN.test(workspaceId)) throw new TypeError("workspaceId is required for every Playtesting query");
        return this.listLatestVersionPage<T>({
            listOptions,
            table,
            selectColumns: "*",
            partitionBy: `workspace_id, ${idColumn}`,
            idColumn,
            cursorId,
            getWhere: () => ({ innerWhere: WORKSPACE_ID_PREDICATE, outerClauses: [], params: { workspaceId } }),
            decode
        });
    }

    /**
  Idempotently create every Playtesting table. Safe to call repeatedly.
  */
    async ensureSchema(): Promise<void> {
        const { endpoint } = resolveOpenLitClickHouseConnection(this.options);
        await ensurePlaytestSchema(endpoint, this.fetchImpl);
        await this.promoteStoredRows({
            table: PLAYTEST_BATCHES_TABLE,
            stalePredicate: storedSchemaIn(PLAYTEST_PROMOTABLE_BATCH_SCHEMAS),
            orderBy: "workspace_id, batch_id, revision",
            promote: promoteStoredBatch
        });
        await this.promoteStoredRows({
            table: PLAYTEST_EPISODES_TABLE,
            stalePredicate: storedSchemaIn(PLAYTEST_PROMOTABLE_EPISODE_SCHEMAS),
            orderBy: "workspace_id, batch_id, episode_id, revision",
            promote: promoteStoredEpisode
        });
        await this.promoteStoredRows({
            table: PLAYTEST_REVIEWS_TABLE,
            stalePredicate: storedSchemaIn(PLAYTEST_PROMOTABLE_REVIEW_SCHEMAS),
            orderBy: "workspace_id, episode_id, review_id, version",
            promote: promoteStoredDiscoveryReview
        });
        await this.promoteStoredRows({
            table: PLAYTEST_HUMAN_STUDIES_TABLE,
            stalePredicate: "JSONHas(payload_json, 'benchmarkId')",
            orderBy: "workspace_id, study_id, version",
            promote: promoteStoredHumanStudy
        });
        await this.promoteStoredRows({
            table: PLAYTEST_HUMAN_SUMMARIES_TABLE,
            stalePredicate: "JSONHas(payload_json, 'benchmarkId')",
            orderBy: "workspace_id, study_id, revision",
            promote: promoteStoredHumanSummary
        });
    }

    // ---- Batches -----------------------------------------------------------

    async insertBatch(record: PlaytestBatch): Promise<void> {
        const row = encodeBatch(record);
        await this.execute(`INSERT INTO ${PLAYTEST_BATCHES_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    async getBatch(workspaceId: string, batchId: string): Promise<PlaytestBatch | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, batch_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_BATCHES_TABLE}
        WHERE workspace_id = {workspaceId:String} AND batch_id = {batchId:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, batchId }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeBatch(rows[0]!) : null;
    }

    async insertLaunchIntent(intent: PlaytestLaunchIntent): Promise<void> {
        assertPlaytestLaunchIntent(intent);
        const row = {
            workspace_id: intent.workspaceId,
            actor_id: intent.actorId,
            request_id: intent.requestId,
            launch_intent_hash: intent.launchIntentHash,
            batch_id: intent.batchId,
            assignment_count: intent.assignmentCount,
            created_at: toClickHouseDateTime(intent.createdAt),
            expires_at: toClickHouseDateTime(intent.expiresAt)
        };
        await this.execute(`INSERT INTO ${PLAYTEST_LAUNCH_INTENTS_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    async getLaunchIntent(workspaceId: string, actorId: string, requestId: string): Promise<PlaytestLaunchIntent | null> {
        const rows = parseNdjsonLines(
            await this.execute(
                `SELECT * FROM ${PLAYTEST_LAUNCH_INTENTS_TABLE} ` +
                    `WHERE workspace_id = {workspaceId:String} ` +
                    `AND actor_id = {actorId:String} AND request_id = {requestId:String} ` +
                    `ORDER BY created_at ASC LIMIT 3 FORMAT JSONEachRow`,
                { workspaceId, actorId, requestId }
            )
        );
        if (rows.length === 0) return null;
        const intents = rows.map(decodeLaunchIntent);
        if (intents.some((intent) => intent.workspaceId !== workspaceId || intent.actorId !== actorId || intent.requestId !== requestId)) {
            throw new PlaytestSourceUnavailableError("ClickHouse returned a launch-intent row outside its requested identity.");
        }
        const first = intents[0]!;
        if (
            intents.some(
                (intent) =>
                    intent.launchIntentHash !== first.launchIntentHash ||
                    intent.batchId !== first.batchId ||
                    intent.assignmentCount !== first.assignmentCount ||
                    intent.createdAt !== first.createdAt ||
                    intent.expiresAt !== first.expiresAt
            )
        ) {
            throw new PlaytestSourceUnavailableError("ClickHouse contains conflicting launch-intent records for one request identity.");
        }
        return first;
    }

    async listBatches(filter: PlaytestBatchFilter, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestBatch>> {
        const limit = clampLimit(listOptions.limit);
        const cursor = decodePlaytestCursor(listOptions.cursor);
        const filterClause = buildBatchWhereClause(filter);
        const innerWhere = WORKSPACE_ID_PREDICATE;
        const outerWhere = appendCursorClause(
            {
                clauses: ["rn = 1", ...filterClause.clauses.slice(1)],
                params: filterClause.params
            },
            cursor,
            "created_at",
            "batch_id"
        );

        const selectQuery =
            `SELECT workspace_id, batch_id, revision, build_sha, status, created_at, payload_json FROM (` +
            `SELECT *, row_number() OVER (PARTITION BY workspace_id, batch_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn ` +
            `FROM ${PLAYTEST_BATCHES_TABLE} WHERE ${innerWhere}) ` +
            `WHERE ${joinWhereClauses(outerWhere)} ORDER BY created_at DESC, batch_id DESC ` +
            `LIMIT {limit:UInt32} FORMAT JSONEachRow`;

        const countQuery =
            `SELECT count() AS total FROM (SELECT workspace_id, batch_id FROM (` +
            `SELECT *, row_number() OVER (PARTITION BY workspace_id, batch_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn ` +
            `FROM ${PLAYTEST_BATCHES_TABLE} WHERE ${innerWhere}) WHERE rn = 1 AND ` +
            `${filterClause.clauses.slice(1).length > 0 ? filterClause.clauses.slice(1).join(" AND ") : "1 = 1"}) ` +
            `FORMAT JSONEachRow`;

        const [rowsText, countText] = await Promise.all([
            this.execute(selectQuery, { ...outerWhere.params, limit }),
            this.execute(countQuery, filterClause.params)
        ]);

        const rows = parseNdjsonLines(rowsText).map(decodeBatch);
        const total = parseTotalCount(countText);
        const nextCursor =
            rows.length === limit && rows.length > 0
                ? encodePlaytestCursor({
                      orderedAt: rows.at(-1)!.createdAt,
                      tiebreakId: rows.at(-1)!.batchId
                  })
                : null;
        return { rows, total, nextCursor };
    }

    async countBatches(filter: PlaytestBatchFilter): Promise<number> {
        const where = buildBatchWhereClause(filter);
        const countQuery = `SELECT count() AS total FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, batch_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_BATCHES_TABLE}
        WHERE workspace_id = {workspaceId:String}
      ) WHERE rn = 1 AND ${where.clauses.slice(1).join(" AND ") || "1 = 1"}
      FORMAT JSONEachRow`;
        return parseTotalCount(await this.execute(countQuery, where.params));
    }

    // ---- Episodes ------------------------------------------------------------

    async insertEpisode(record: PlaytestEpisode): Promise<void> {
        const row = encodeEpisode(record);
        await this.execute(`INSERT INTO ${PLAYTEST_EPISODES_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    /**
  Deterministically reads the latest revision of one episode, or null.
  */
    async getEpisode(workspaceId: string, episodeId: string): Promise<PlaytestEpisode | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, episode_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_EPISODES_TABLE}
        WHERE workspace_id = {workspaceId:String} AND episode_id = {episodeId:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, episodeId }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeEpisode(rows[0]!) : null;
    }

    /**
  Resolve a bounded set of episode links in indexed, workspace-scoped batches.
  */
    async getEpisodesByIds(workspaceId: string, episodeIds: readonly string[]): Promise<readonly PlaytestEpisode[]> {
        if (!workspaceId.trim() || episodeIds.length > 200 || episodeIds.some((id) => !id.trim() || id.length > 256)) {
            throw new TypeError("Episode-link lookup must contain at most 200 bounded IDs.");
        }
        const ids = [...new Set(episodeIds)];
        if (ids.length === 0) return [];
        const parameters: Record<string, string> = { workspaceId };
        const placeholders = ids.map((id, index) => {
            const name = "episodeId" + String(index);
            parameters[name] = id;
            return `{${name}:String}`;
        });
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, episode_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_EPISODES_TABLE}
        WHERE workspace_id = {workspaceId:String} AND episode_id IN (${placeholders.join(",")})
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            parameters
        );
        return parseNdjsonLines(text).map(decodeEpisode);
    }

    async listEpisodes(filter: PlaytestEpisodeFilter, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestEpisode>> {
        const limit = clampLimit(listOptions.limit);
        const cursor = decodePlaytestCursor(listOptions.cursor);
        const filterClause = buildEpisodeWhereClause(filter);
        const restClauses = filterClause.clauses.slice(1);
        const innerWhere = WORKSPACE_ID_PREDICATE;

        const outerWhere = appendCursorClause(
            {
                clauses: ["rn = 1", ...restClauses],
                params: filterClause.params
            },
            cursor,
            "assigned_at",
            "episode_id"
        );

        const selectQuery =
            `SELECT workspace_id, batch_id, episode_id, revision, build_sha, assignment_id, status, game_outcome, assigned_at, created_at, payload_json FROM (` +
            `SELECT *, row_number() OVER (PARTITION BY workspace_id, episode_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn ` +
            `FROM ${PLAYTEST_EPISODES_TABLE} WHERE ${innerWhere}) ` +
            `WHERE ${joinWhereClauses(outerWhere)} ORDER BY assigned_at DESC, episode_id DESC ` +
            `LIMIT {limit:UInt32} FORMAT JSONEachRow`;

        const countQuery =
            `SELECT count() AS total FROM (` +
            `SELECT *, row_number() OVER (PARTITION BY workspace_id, episode_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn ` +
            `FROM ${PLAYTEST_EPISODES_TABLE} WHERE ${innerWhere}) WHERE rn = 1 AND ` +
            `${restClauses.length > 0 ? restClauses.join(" AND ") : "1 = 1"} ` +
            `FORMAT JSONEachRow`;

        const [rowsText, countText] = await Promise.all([
            this.execute(selectQuery, {
                ...outerWhere.params,
                limit
            }),
            this.execute(countQuery, {
                ...filterClause.params
            })
        ]);

        const rows = parseNdjsonLines(rowsText).map(decodeEpisode);
        const total = parseTotalCount(countText);
        const nextCursor =
            rows.length === limit && rows.length > 0
                ? encodePlaytestCursor({
                      orderedAt: rows.at(-1)!.assignedAt,
                      tiebreakId: rows.at(-1)!.episodeId
                  })
                : null;
        return { rows, total, nextCursor };
    }

    async countEpisodes(filter: PlaytestEpisodeFilter): Promise<number> {
        const where = buildEpisodeWhereClause(filter);
        const countQuery = `SELECT count() AS total FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, episode_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_EPISODES_TABLE}
        WHERE workspace_id = {workspaceId:String}
      ) WHERE rn = 1 AND ${where.clauses.slice(1).join(" AND ") || "1 = 1"}
      FORMAT JSONEachRow`;
        return parseTotalCount(
            await this.execute(countQuery, {
                ...where.params
            })
        );
    }

    // ---- Findings ------------------------------------------------------------

    /**
  Store a finding revision. Of requests racing for one revision of a finding,
  exactly one is stored; the same revision again is idempotent, and any other
  throws `PlaytestRevisionConflictError`.
  */
    async insertFinding(workspaceId: string, record: PlaytestFinding): Promise<void> {
        await this.insertRevision(PLAYTEST_FINDINGS_TABLE, "finding_id", encodeFinding(workspaceId, record));
    }

    async getFinding(workspaceId: string, findingId: string): Promise<PlaytestFinding | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, finding_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_FINDINGS_TABLE}
        WHERE workspace_id = {workspaceId:String} AND finding_id = {findingId:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, findingId }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeFinding(rows[0]!) : null;
    }

    /**
  Latest revision of the finding with this fingerprint in the given
  workspace, or null if none exists. `fingerprint` is a SHA-256
  hexadecimal digest produced by Runtime over
  `playtestFindingIdentityHashInput(identity)`. The query always binds
  `workspaceId` (mandatory scope) and `fingerprint` (validated on
  encode/decode) through ClickHouse parameters; the SQL text is fixed
  so a caller cannot smuggle a different column.
  */
    async getLatestFindingByFingerprint(workspaceId: string, fingerprint: string): Promise<PlaytestFinding | null> {
        if (typeof fingerprint !== "string" || !SHA256_PATTERN.test(fingerprint)) {
            throw new TypeError("getLatestFindingByFingerprint requires a SHA-256 fingerprint.");
        }
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, fingerprint ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_FINDINGS_TABLE}
        WHERE workspace_id = {workspaceId:String} AND fingerprint = {fingerprint:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, fingerprint: fingerprint.toLowerCase() }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeFinding(rows[0]!) : null;
    }

    listFindings(filter: PlaytestFindingFilter, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestFinding>> {
        return this.listLatestVersionPage<PlaytestFinding>({
            listOptions,
            table: PLAYTEST_FINDINGS_TABLE,
            selectColumns:
                "workspace_id, finding_id, version, fingerprint, severity, investigation_status, verification_stage, evidence_status, created_at, payload_json",
            partitionBy: "workspace_id, finding_id",
            idColumn: "finding_id",
            cursorId: (finding) => finding.findingId,
            getWhere: () => latestVersionWhere(buildFindingWhereClause(filter)),
            decode: decodeFinding
        });
    }

    /**
  Store a benchmark version. Its content hash is recomputed here and on every
  read; a benchmark whose hash disagrees with its content is refused, and a
  version another request stored first throws `PlaytestRevisionConflictError`.
  */
    async insertBenchmark(benchmark: PlaytestBenchmark): Promise<void> {
        await this.insertRevision(PLAYTEST_FROZEN_BENCHMARKS_TABLE, "benchmark_id", encodeBenchmark(benchmark));
    }

    /**
  One benchmark version, or its latest version when none is named.
  */
    async getBenchmark(workspaceId: string, benchmarkId: string, version?: number): Promise<PlaytestBenchmark | null> {
        const row = await this.latestRow(PLAYTEST_FROZEN_BENCHMARKS_TABLE, "benchmark_id", workspaceId, benchmarkId, version);
        return row === null ? null : decodeBenchmark(row);
    }

    listBenchmarks(workspaceId: string, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestBenchmark>> {
        return this.workspacePage(
            PLAYTEST_FROZEN_BENCHMARKS_TABLE,
            "benchmark_id",
            workspaceId,
            listOptions,
            (benchmark) => benchmark.benchmarkId,
            decodeBenchmark
        );
    }

    /**
  Register an experiment; one already registered under its id throws
  `PlaytestRevisionConflictError`.
  */
    async insertExperiment(experiment: PlaytestExperiment): Promise<void> {
        await this.insertRevision(PLAYTEST_REGISTERED_EXPERIMENTS_TABLE, "experiment_id", encodeExperiment(experiment));
    }

    async getExperiment(workspaceId: string, experimentId: string): Promise<PlaytestExperiment | null> {
        const row = await this.latestRow(PLAYTEST_REGISTERED_EXPERIMENTS_TABLE, "experiment_id", workspaceId, experimentId);
        return row === null ? null : decodeExperiment(row);
    }

    listExperiments(workspaceId: string, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestExperiment>> {
        return this.workspacePage(
            PLAYTEST_REGISTERED_EXPERIMENTS_TABLE,
            "experiment_id",
            workspaceId,
            listOptions,
            (experiment) => experiment.experimentId,
            decodeExperiment
        );
    }

    /**
  Append a comparison revision; a disposition is a later revision of it. A
  revision another request stored first throws `PlaytestRevisionConflictError`.
  */
    async insertComparison(comparison: PlaytestComparison): Promise<void> {
        await this.insertRevision(PLAYTEST_BUILD_COMPARISONS_TABLE, "comparison_id", encodeComparison(comparison));
    }

    async getComparison(workspaceId: string, comparisonId: string): Promise<PlaytestComparison | null> {
        const row = await this.latestRow(PLAYTEST_BUILD_COMPARISONS_TABLE, "comparison_id", workspaceId, comparisonId);
        return row === null ? null : decodeComparison(row);
    }

    listComparisons(workspaceId: string, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestComparison>> {
        return this.workspacePage(
            PLAYTEST_BUILD_COMPARISONS_TABLE,
            "comparison_id",
            workspaceId,
            listOptions,
            (comparison) => comparison.comparisonId,
            decodeComparison
        );
    }

    async countFindings(filter: PlaytestFindingFilter): Promise<number> {
        const where = buildFindingWhereClause(filter);
        const countQuery = `SELECT count() AS total FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, finding_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_FINDINGS_TABLE}
        WHERE workspace_id = {workspaceId:String}
      ) WHERE rn = 1 AND ${where.clauses.slice(1).join(" AND ") || "1 = 1"}
      FORMAT JSONEachRow`;
        return parseTotalCount(await this.execute(countQuery, where.params));
    }

    /**
  How many findings cite each of these sessions, in the order they are named,
  each session once.

  A finding cites a session when the latest revision's evidence names that
  session's episode: the source episode that showed the symptom and every
  reproduction episode that showed it again, so one finding counts for each
  session it cites. An earlier revision never counts: a revision only adds
  evidence, and the latest is the finding as it stands. ClickHouse returns
  only the latest revisions that cite one of the sessions, so the read is
  bounded by the sessions named rather than by the workspace's findings, and
  each returned finding is decoded -- and so checked against its workspace --
  before it is counted.
  */
    async countFindingsCitingEpisodes(workspaceId: string, episodeIds: readonly string[]): Promise<readonly PlaytestEpisodeFindingCount[]> {
        if (
            !workspaceId.trim() ||
            episodeIds.length > CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES ||
            episodeIds.some((id) => !id.trim() || id.length > 256)
        ) {
            throw new TypeError(
                `A finding count names at most ${String(CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES)} bounded session IDs.`
            );
        }
        const ids = [...new Set(episodeIds)];
        if (ids.length === 0) return [];
        const parameters: Record<string, string> = { workspaceId };
        const placeholders = ids.map((id, index) => {
            const name = "citedEpisodeId" + String(index);
            parameters[name] = id;
            return `{${name}:String}`;
        });
        const text = await this.execute(
            `SELECT workspace_id, finding_id, version, fingerprint, severity, investigation_status, verification_stage, evidence_status, created_at, payload_json FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, finding_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_FINDINGS_TABLE}
        WHERE workspace_id = {workspaceId:String}
      ) WHERE rn = 1 AND hasAny(
        arrayMap(reference -> JSONExtractString(reference, 'id'), arrayFilter(reference -> JSONExtractString(reference, 'kind') = 'episode', JSONExtractArrayRaw(payload_json, 'evidenceRefs'))),
        [${placeholders.join(",")}]
      )
      FORMAT JSONEachRow`,
            parameters
        );
        const counts = new Map(ids.map((id) => [id, 0]));
        for (const row of parseNdjsonLines(text)) {
            const finding = decodeFinding(row);
            const cited = new Set(finding.evidenceRefs.filter((reference) => reference.kind === "episode").map((reference) => reference.id));
            for (const episodeId of cited) {
                const current = counts.get(episodeId);
                if (current !== undefined) counts.set(episodeId, current + 1);
            }
        }
        return ids.map((episodeId) => ({ episodeId, findingCount: counts.get(episodeId)! }));
    }

    // ---- Reviews ---------------------------------------------------------------

    async insertDiscoveryReview(record: PlaytestDiscoverySessionReview): Promise<void> {
        const row = encodeDiscoveryReview(record.workspaceId, record);
        await this.execute(`INSERT INTO ${PLAYTEST_REVIEWS_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    /**
  Latest immutable discovery review covering one episode, if one exists:
  its own review or a review of a packet it shared with sibling episodes.
  */
    async getLatestDiscoveryReviewForEpisode(workspaceId: string, episodeId: string): Promise<PlaytestDiscoverySessionReview | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, review_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_REVIEWS_TABLE}
        WHERE workspace_id = {workspaceId:String} AND has(episode_ids, {episodeId:String})
      ) WHERE rn = 1 ORDER BY created_at DESC, review_id DESC LIMIT 1
      FORMAT JSONEachRow`,
            {
                workspaceId,
                episodeId
            }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeDiscoveryReview(rows[0]!) : null;
    }

    /**
  List the persisted analyst reviews of one workspace, newest first.
  
  Every filter is applied at ClickHouse before pagination and the count
  is the full matching population, not the loaded page. Only the latest
  version of each review is listed: a review is append-only, and a
  superseded version is not what the analyst concluded.
  */
    listReviews(filter: PlaytestReviewListFilter, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<PlaytestReviewSummary>> {
        return this.listLatestVersionPage<PlaytestReviewSummary>({
            listOptions,
            table: PLAYTEST_REVIEWS_TABLE,
            selectColumns: "workspace_id, episode_id, episode_ids, review_id, version, created_at, payload_json",
            partitionBy: "workspace_id, review_id",
            idColumn: "review_id",
            cursorId: (review) => review.reviewId,

            getWhere: () => {
                const where = buildReviewWhereClause(filter);
                return {
                    innerWhere: where.innerClauses.join(" AND "),
                    outerClauses: where.outerClauses,
                    params: where.params
                };
            },
            decode: decodeReviewSummary
        });
    }

    /**
  The number of persisted reviews matching a filter, before pagination.
  */
    async countReviews(filter: PlaytestReviewListFilter): Promise<number> {
        const where = buildReviewWhereClause(filter);
        const countQuery = `SELECT count() AS total FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, review_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_REVIEWS_TABLE}
        WHERE ${where.innerClauses.join(" AND ")}
      ) WHERE rn = 1 AND ${where.outerClauses.join(" AND ") || "1 = 1"}
      FORMAT JSONEachRow`;
        return parseTotalCount(await this.execute(countQuery, where.params));
    }

    // ---- Human Studies -------------------------------------------------------

    async insertHumanStudy(record: HumanPlaytestStudy): Promise<void> {
        const row = encodeHumanStudy(record);
        await this.execute(`INSERT INTO ${PLAYTEST_HUMAN_STUDIES_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    async getLatestHumanStudy(workspaceId: string, studyId: string): Promise<HumanPlaytestStudy | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, study_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_HUMAN_STUDIES_TABLE}
        WHERE workspace_id = {workspaceId:String} AND study_id = {studyId:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, studyId }
        );
        const rows = parseNdjsonLines(text);
        return rows.length > 0 ? decodeHumanStudy(rows[0]!) : null;
    }

    listHumanStudies(filter: PlaytestHumanStudyFilter, listOptions: PlaytestListOptions = {}): Promise<PlaytestPage<HumanPlaytestStudy>> {
        return this.listLatestVersionPage<HumanPlaytestStudy>({
            listOptions,
            table: PLAYTEST_HUMAN_STUDIES_TABLE,
            selectColumns: "workspace_id, study_id, version, instrument, approved, created_at, payload_json",
            partitionBy: "workspace_id, study_id",
            idColumn: "study_id",
            cursorId: (study) => study.studyId,
            getWhere: () => latestVersionWhere(buildHumanStudyWhereClause(filter)),
            decode: decodeHumanStudy
        });
    }

    async countHumanStudies(filter: PlaytestHumanStudyFilter): Promise<number> {
        const where = buildHumanStudyWhereClause(filter);
        const countQuery = `SELECT count() AS total FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, study_id ORDER BY version DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_HUMAN_STUDIES_TABLE}
        WHERE workspace_id = {workspaceId:String}
      ) WHERE rn = 1 AND ${where.clauses.slice(1).join(" AND ") || "1 = 1"}
      FORMAT JSONEachRow`;
        return parseTotalCount(await this.execute(countQuery, where.params));
    }

    // ---- Human Summaries (Aggregated reads with small-cell privacy) -----------

    async insertHumanSummary(record: PlaytestHumanAggregateRecord): Promise<void> {
        const row = encodeHumanSummary(record);
        await this.execute(`INSERT INTO ${PLAYTEST_HUMAN_SUMMARIES_TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row) + "\n");
    }

    async getHumanValidationSummary(workspaceId: string, studyId: string): Promise<PlaytestHumanValidationSummary | null> {
        const text = await this.execute(
            `SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY workspace_id, study_id ORDER BY revision DESC, cityHash64(payload_json) DESC, payload_json DESC) AS rn
        FROM ${PLAYTEST_HUMAN_SUMMARIES_TABLE}
        WHERE workspace_id = {workspaceId:String} AND study_id = {studyId:String}
      ) WHERE rn = 1
      FORMAT JSONEachRow`,
            { workspaceId, studyId }
        );
        const rows = parseNdjsonLines(text);
        return this.resolveHumanValidationSummary(rows[0]);
    }

    getLatestHumanSummary(workspaceId: string, studyId: string): Promise<PlaytestHumanValidationSummary | null> {
        return this.getHumanValidationSummary(workspaceId, studyId);
    }
}
