/**
Fixed-fragment WHERE-clause builders for the Playtesting repository.

Every fragment here is a constant string keyed to one named filter; the
only thing that varies per call is the *value* bound through
runParameterizedClickHouseStatement's params, never the SQL text itself.
A caller cannot inject a new column or operator -- only choose which of
these fixed, pre-written clauses to include.
*/

import { SHA256_PATTERN } from "@simulatorlife/autodev-core";

import type { ClickHouseParameterValue } from "../clickhouse/clickhouse-client.ts";
import type { PlaytestKeysetCursor } from "./cursor.ts";
import type {
    PlaytestBatchFilter,
    PlaytestBenchmarkFilter,
    PlaytestComparisonFilter,
    PlaytestEpisodeFilter,
    PlaytestExperimentFilter,
    PlaytestFindingFilter,
    PlaytestHumanStudyFilter
} from "./types.ts";

/**
A finding's public id: the `finding-` prefix and its SHA-256 fingerprint.
*/
const FINDING_ID_PATTERN = /^finding-[a-f\d]{64}$/u;

export interface BoundWhereClause {
    readonly clauses: readonly string[];
    readonly params: Record<string, ClickHouseParameterValue>;
}

/**
workspace_id is required on every query; never optional.
*/
function requireWorkspace(workspaceId: string): BoundWhereClause {
    if (workspaceId.trim().length === 0) {
        throw new TypeError("workspaceId is required for every Playtesting query");
    }
    return {
        clauses: ["workspace_id = {workspaceId:String}"],
        params: { workspaceId }
    };
}

export function buildEpisodeWhereClause(filter: PlaytestEpisodeFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.query !== undefined) {
        // The search is a substring match over the columns that identify the
        // session, so a reader can paste the id they were given. The match is
        // case-insensitive because an id typed from a terminal is often typed
        // in the wrong case.
        clauses.push(
            "(positionCaseInsensitive(episode_id, {query:String}) > 0 OR " +
                "positionCaseInsensitive(batch_id, {query:String}) > 0 OR " +
                "positionCaseInsensitive(scenario, {query:String}) > 0 OR " +
                "positionCaseInsensitive(policy, {query:String}) > 0 OR " +
                "positionCaseInsensitive(cohort, {query:String}) > 0)"
        );
        parameters.query = filter.query;
    }
    if (filter.batchId !== undefined) {
        clauses.push("batch_id = {batchId:String}");
        parameters.batchId = filter.batchId;
    }
    if (filter.buildSha !== undefined) {
        clauses.push("build_sha = {buildSha:String}");
        parameters.buildSha = filter.buildSha;
    }
    if (filter.scenario !== undefined) {
        clauses.push("scenario = {scenario:String}");
        parameters.scenario = filter.scenario;
    }
    if (filter.policy !== undefined) {
        clauses.push("policy = {policy:String}");
        parameters.policy = filter.policy;
    }
    if (filter.cohort !== undefined) {
        clauses.push("cohort = {cohort:String}");
        parameters.cohort = filter.cohort;
    }
    if (filter.status !== undefined) {
        clauses.push("status = {status:String}");
        parameters.status = filter.status;
    }
    if (filter.gameOutcome !== undefined) {
        clauses.push("game_outcome = {gameOutcome:String}");
        parameters.gameOutcome = filter.gameOutcome;
    }
    if (filter.reviewStatus !== undefined) {
        clauses.push(
            filter.reviewStatus === "reviewed"
                ? "episode_id IN (SELECT episode_id FROM playtest_reviews WHERE workspace_id = {workspaceId:String})"
                : "episode_id NOT IN (SELECT episode_id FROM playtest_reviews WHERE workspace_id = {workspaceId:String})"
        );
    }
    if (filter.startedAtFrom !== undefined) {
        clauses.push("started_at >= {startedAtFrom:DateTime64(3)}");
        parameters.startedAtFrom = filter.startedAtFrom;
    }
    if (filter.startedAtTo !== undefined) {
        clauses.push("started_at <= {startedAtTo:DateTime64(3)}");
        parameters.startedAtTo = filter.startedAtTo;
    }
    return { clauses, params: parameters };
}

export function buildFindingWhereClause(filter: PlaytestFindingFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.fingerprint !== undefined) {
        if (typeof filter.fingerprint !== "string" || !SHA256_PATTERN.test(filter.fingerprint)) {
            throw new TypeError("PlaytestFindingFilter.fingerprint must be a SHA-256 hexadecimal digest.");
        }
        clauses.push("fingerprint = {fingerprint:String}");
        parameters.fingerprint = filter.fingerprint;
    }
    if (filter.findingId !== undefined) {
        if (typeof filter.findingId !== "string" || !FINDING_ID_PATTERN.test(filter.findingId)) {
            throw new TypeError("PlaytestFindingFilter.findingId must be a finding id.");
        }
        clauses.push("finding_id = {findingId:String}");
        parameters.findingId = filter.findingId;
    }
    if (filter.severity !== undefined) {
        clauses.push("severity = {severity:String}");
        parameters.severity = filter.severity;
    }
    if (filter.status !== undefined) {
        clauses.push("status = {status:String}");
        parameters.status = filter.status;
    }
    if (filter.verificationStage !== undefined) {
        clauses.push("verification_stage = {verificationStage:String}");
        parameters.verificationStage = filter.verificationStage;
    }
    if (filter.evidenceStatus !== undefined) {
        clauses.push("evidence_status = {evidenceStatus:String}");
        parameters.evidenceStatus = filter.evidenceStatus;
    }
    return { clauses, params: parameters };
}

export function buildBatchWhereClause(filter: PlaytestBatchFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.buildSha !== undefined) {
        clauses.push("build_sha = {buildSha:String}");
        parameters.buildSha = filter.buildSha;
    }
    if (filter.status !== undefined) {
        clauses.push("status = {status:String}");
        parameters.status = filter.status;
    }
    return { clauses, params: parameters };
}

export function buildComparisonWhereClause(filter: PlaytestComparisonFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.benchmarkId !== undefined) {
        clauses.push("benchmark_id = {benchmarkId:String}");
        parameters.benchmarkId = filter.benchmarkId;
    }
    if (filter.experimentId !== undefined) {
        clauses.push("experiment_id = {experimentId:String}");
        parameters.experimentId = filter.experimentId;
    }
    if (filter.decision !== undefined) {
        clauses.push("decision = {decision:String}");
        parameters.decision = filter.decision;
    }
    return { clauses, params: parameters };
}

export function buildBenchmarkWhereClause(filter: PlaytestBenchmarkFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.referenceBuildSha !== undefined) {
        clauses.push("reference_build_sha = {referenceBuildSha:String}");
        parameters.referenceBuildSha = filter.referenceBuildSha;
    }
    if (filter.measurementVersion !== undefined) {
        clauses.push("measurement_version = {measurementVersion:String}");
        parameters.measurementVersion = filter.measurementVersion;
    }
    return { clauses, params: parameters };
}

export function buildExperimentWhereClause(filter: PlaytestExperimentFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.benchmarkId !== undefined) {
        clauses.push("benchmark_id = {benchmarkId:String}");
        parameters.benchmarkId = filter.benchmarkId;
    }
    if (filter.state !== undefined) {
        clauses.push("state = {state:String}");
        parameters.state = filter.state;
    }
    return { clauses, params: parameters };
}

export function buildHumanStudyWhereClause(filter: PlaytestHumanStudyFilter): BoundWhereClause {
    const base = requireWorkspace(filter.workspaceId);
    const clauses = [...base.clauses];
    const parameters: Record<string, ClickHouseParameterValue> = {
        ...base.params
    };

    if (filter.benchmarkId !== undefined) {
        clauses.push("benchmark_id = {benchmarkId:String}");
        parameters.benchmarkId = filter.benchmarkId;
    }
    if (filter.instrument !== undefined) {
        clauses.push("instrument = {instrument:String}");
        parameters.instrument = filter.instrument;
    }
    if (filter.approved !== undefined) {
        clauses.push("approved = {approved:UInt8}");
        parameters.approved = filter.approved ? 1 : 0;
    }
    return { clauses, params: parameters };
}

/**
Append the fixed keyset-pagination clause for "rows ordered by
(orderedAt DESC, id DESC), strictly before this cursor".
*/
export function appendCursorClause(
    base: BoundWhereClause,
    cursor: PlaytestKeysetCursor | null,
    orderedAtColumn: string,
    idColumn: string
): BoundWhereClause {
    if (cursor === null) return base;
    const fragment =
        "(" +
        orderedAtColumn +
        " < {cursorOrderedAt:DateTime64(3)} OR (" +
        orderedAtColumn +
        " = {cursorOrderedAt:DateTime64(3)} AND " +
        idColumn +
        " < {cursorTiebreakId:String}))";
    return {
        clauses: [...base.clauses, fragment],
        params: {
            ...base.params,
            cursorOrderedAt: cursor.orderedAt,
            cursorTiebreakId: cursor.tiebreakId
        }
    };
}

export function joinWhereClauses(clause: BoundWhereClause): string {
    return clause.clauses.join(" AND ");
}
