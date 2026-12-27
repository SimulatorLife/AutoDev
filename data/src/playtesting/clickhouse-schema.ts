/**
Idempotent ClickHouse tables for Playtesting evidence and launch receipts.
*/

import { PLAYTEST_EXECUTION_MODES } from "@simulatorlife/autodev-core";

import { runParameterizedClickHouseStatement } from "../clickhouse/clickhouse-client.ts";
import { PlaytestSourceUnavailableError } from "./errors.ts";
import { toClickHouseDateTime } from "./row-codec.ts";

export const PLAYTEST_DATA_SCHEMA_VERSION = 1 as const;
export const PLAYTEST_BATCHES_TABLE = "playtest_batches";
export const PLAYTEST_LAUNCH_INTENTS_TABLE = "playtest_launch_intents";
export const PLAYTEST_EPISODES_TABLE = "playtest_episodes";
export const PLAYTEST_FINDINGS_TABLE = "playtest_findings";
export const PLAYTEST_REVIEWS_TABLE = "playtest_reviews";
export const PLAYTEST_HUMAN_STUDIES_TABLE = "playtest_human_studies";
export const PLAYTEST_HUMAN_SUMMARIES_TABLE = "playtest_human_summaries";
export const PLAYTEST_SCHEMA_MIGRATIONS_TABLE = "playtest_schema_migrations";
/**
Benchmarks, experiments and comparisons rebuilt on matched launch conditions.
Their names differ from the retired comparison tables, which a fresh database
still drops through the retirement migration.
*/
export const PLAYTEST_FROZEN_BENCHMARKS_TABLE = "playtest_frozen_benchmarks";
export const PLAYTEST_REGISTERED_EXPERIMENTS_TABLE = "playtest_registered_experiments";
export const PLAYTEST_BUILD_COMPARISONS_TABLE = "playtest_build_comparisons";

/**
How many recent inserts each revisioned table remembers by deduplication
token. Data writes a finding revision, a benchmark version, an experiment or a
comparison revision with a token naming its table, workspace, id and
revision, so of racing writers for one revision ClickHouse stores the first
and drops the rest; the window only has to outlast a race, not the table's
history, because a writer first reads whether the revision exists.
*/
export const PLAYTEST_REVISION_DEDUPLICATION_WINDOW = 1000;

/* payload_json is the complete versioned Core artifact. The other columns are
 * bounded indexes only; traces and frames remain Runtime-owned artifacts. */
const CREATE_PLAYTEST_BATCHES = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_BATCHES_TABLE} (
  workspace_id String,
  batch_id String,
  revision UInt32,
  build_sha String,
  measurement_version String,
  status String,
  assigned UInt32,
  started UInt32,
  completed UInt32,
  crashed UInt32,
  infrastructure_failed UInt32,
  cancelled UInt32,
  budget_truncated UInt32,
  reviewed UInt32,
  eligible UInt32,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, batch_id, revision)
`;

const CREATE_PLAYTEST_LAUNCH_INTENTS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_LAUNCH_INTENTS_TABLE} (
  workspace_id String,
  actor_id String,
  request_id String,
  launch_intent_hash String,
  batch_id String,
  assignment_count UInt32,
  created_at DateTime64(3, 'UTC'),
  expires_at DateTime64(3, 'UTC')
) ENGINE = MergeTree
ORDER BY (workspace_id, actor_id, request_id, created_at)
TTL toDate(created_at) + INTERVAL 90 DAY DELETE
`;

const CREATE_PLAYTEST_EPISODES = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_EPISODES_TABLE} (
  workspace_id String,
  batch_id String,
  episode_id String,
  revision UInt32,
  assignment_id Nullable(String),
  status String,
  game_outcome String,
  build_sha String,
  assigned_at DateTime64(3),
  started_at Nullable(DateTime64(3)),
  completed_at Nullable(DateTime64(3)),
  step_count UInt32,
  trace_hash_manifest String,
  frame_manifest_ref Nullable(String),
  replay_status String,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, batch_id, episode_id, revision)
`;

const CREATE_PLAYTEST_FINDINGS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_FINDINGS_TABLE} (
  workspace_id String,
  finding_id String,
  version UInt32,
  fingerprint String,
  severity String,
  investigation_status String,
  verification_stage String,
  evidence_status String,
  affected_episodes Nullable(UInt32),
  total_eligible_episodes Nullable(UInt32),
  affected_opportunities Nullable(UInt32),
  total_eligible_opportunities Nullable(UInt32),
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, fingerprint, finding_id, version)
SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}
`;

/**
Idempotent migration that adds the `fingerprint` column to an existing
`playtest_findings` table on clusters provisioned before the §11
duplicate-flood work landed. `ALTER ... ADD COLUMN IF NOT EXISTS` is a
no-op when the column already exists; the same call sequence against a
fresh table is a no-op because `CREATE TABLE IF NOT EXISTS` already
declared the column.
*/
const ALTER_PLAYTEST_FINDINGS_ADD_FINGERPRINT = `
ALTER TABLE ${PLAYTEST_FINDINGS_TABLE}
ADD COLUMN IF NOT EXISTS fingerprint String
`;

const ALTER_PLAYTEST_FINDINGS_NULLABLE_FREQUENCY = [
    "affected_episodes",
    "total_eligible_episodes",
    "affected_opportunities",
    "total_eligible_opportunities"
].map((column) => `ALTER TABLE ${PLAYTEST_FINDINGS_TABLE} MODIFY COLUMN ${column} Nullable(UInt32)`);

const CREATE_PLAYTEST_REVIEWS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_REVIEWS_TABLE} (
  workspace_id String,
  episode_id String,
  episode_ids Array(String),
  review_id String,
  version UInt32,
  author_role String,
  measurement_version String,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, episode_id, review_id, version)
`;

const CREATE_PLAYTEST_HUMAN_STUDIES = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_HUMAN_STUDIES_TABLE} (
  workspace_id String,
  study_id String,
  version UInt32,
  instrument String,
  approved UInt8,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, study_id, version)
`;

const CREATE_PLAYTEST_HUMAN_SUMMARIES = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_HUMAN_SUMMARIES_TABLE} (
  workspace_id String,
  study_id String,
  revision UInt32,
  build_sha Nullable(String),
  retained_participants UInt32,
  is_tombstone UInt8,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, study_id, revision)
`;

const CREATE_PLAYTEST_FROZEN_BENCHMARKS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_FROZEN_BENCHMARKS_TABLE} (
  workspace_id String,
  benchmark_id String,
  version UInt32,
  content_hash String,
  reference_build String,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, benchmark_id, version)
SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}
`;

const CREATE_PLAYTEST_REGISTERED_EXPERIMENTS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_REGISTERED_EXPERIMENTS_TABLE} (
  workspace_id String,
  experiment_id String,
  version UInt32,
  benchmark_id String,
  benchmark_version UInt32,
  candidate_build String,
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, experiment_id, version)
SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}
`;

const CREATE_PLAYTEST_BUILD_COMPARISONS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_BUILD_COMPARISONS_TABLE} (
  workspace_id String,
  comparison_id String,
  version UInt32,
  experiment_id String,
  mode String,
  decision String,
  disposition Nullable(String),
  created_at DateTime64(3),
  payload_json String
) ENGINE = MergeTree
ORDER BY (workspace_id, comparison_id, version)
SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}
`;

/**
The one-time migrations a Playtesting database has applied. A migration that
deletes or rewrites rows runs only while its id is absent, and records it
once it has applied, so a later start or a lazily initializing process never
reissues it.
*/
const CREATE_PLAYTEST_SCHEMA_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS ${PLAYTEST_SCHEMA_MIGRATIONS_TABLE} (
  migration_id String,
  applied_at DateTime64(3, 'UTC')
) ENGINE = MergeTree
ORDER BY migration_id
`;

export const PLAYTEST_SCHEMA_STATEMENTS: readonly string[] = [
    CREATE_PLAYTEST_BATCHES,
    CREATE_PLAYTEST_LAUNCH_INTENTS,
    CREATE_PLAYTEST_EPISODES,
    CREATE_PLAYTEST_FINDINGS,
    CREATE_PLAYTEST_REVIEWS,
    CREATE_PLAYTEST_HUMAN_STUDIES,
    CREATE_PLAYTEST_HUMAN_SUMMARIES,
    CREATE_PLAYTEST_FROZEN_BENCHMARKS,
    CREATE_PLAYTEST_REGISTERED_EXPERIMENTS,
    CREATE_PLAYTEST_BUILD_COMPARISONS,
    CREATE_PLAYTEST_SCHEMA_MIGRATIONS
];

/**
Idempotent migration adding the batch-local assignment index to episode
tables provisioned before batch assignment manifests existed.
*/
const ALTER_PLAYTEST_EPISODES_ADD_ASSIGNMENT = `
ALTER TABLE ${PLAYTEST_EPISODES_TABLE}
ADD COLUMN IF NOT EXISTS assignment_id Nullable(String)
`;

/**
Idempotent follow-up migrations that bring pre-§11 `playtest_findings`
tables up to the canonical schema (fingerprint index and nullable unknown
prevalence). Safe to apply on already-migrated tables.
*/
export const PLAYTEST_FINDING_SCHEMA_MIGRATIONS: readonly string[] = [
    ALTER_PLAYTEST_FINDINGS_ADD_FINGERPRINT,
    ...ALTER_PLAYTEST_FINDINGS_NULLABLE_FREQUENCY
];

/**
Idempotent follow-up migration that indexes every episode a review covers;
a review of a packet over several episodes is stored once and found from
each of them. `episode_id` stays the first episode, the table's sort key.
*/
export const PLAYTEST_REVIEW_SCHEMA_MIGRATIONS: readonly string[] = [
    `ALTER TABLE ${PLAYTEST_REVIEWS_TABLE} ADD COLUMN IF NOT EXISTS episode_ids Array(String) AFTER episode_id`
];

/**
Idempotent follow-up migrations for batch assignment pairing.
*/
export const PLAYTEST_ASSIGNMENT_SCHEMA_MIGRATIONS: readonly string[] = [ALTER_PLAYTEST_EPISODES_ADD_ASSIGNMENT];

/**
Keep immutable launch-request timestamps independent of server timezone.
*/
export const PLAYTEST_LAUNCH_INTENT_SCHEMA_MIGRATIONS: readonly string[] = [
    `ALTER TABLE ${PLAYTEST_LAUNCH_INTENTS_TABLE} ` +
        `MODIFY COLUMN created_at DateTime64(3, 'UTC'), ` +
        `MODIFY COLUMN expires_at DateTime64(3, 'UTC')`
];

const VISUAL_EXECUTION_MODE = PLAYTEST_EXECUTION_MODES[0];

/**
Schemas that held autonomous-visual runs beside runs no product path can read.
*/
const MIXED_MODE_BATCH_SCHEMAS = ["autodev-playtest-batch-v4"] as const;
const MIXED_MODE_EPISODE_SCHEMAS = [
    "autodev-playtest-episode-v5",
    "autodev-playtest-episode-v6",
    "autodev-playtest-episode-v7",
    "autodev-playtest-episode-v8"
] as const;

/**
The retired artifact schemas that autonomous-visual runs were stored under.
The repository promotes these rows; the statements below never delete one.
*/
export const PLAYTEST_PROMOTABLE_BATCH_SCHEMAS = [...MIXED_MODE_BATCH_SCHEMAS, "autodev-playtest-batch-v5", "autodev-playtest-batch-v6"] as const;
export const PLAYTEST_PROMOTABLE_EPISODE_SCHEMAS = [
    ...MIXED_MODE_EPISODE_SCHEMAS,
    "autodev-playtest-episode-v9",
    "autodev-playtest-episode-v10",
    "autodev-playtest-episode-v11",
    "autodev-playtest-episode-v12"
] as const;

/**
The discovery review schemas a review of one episode was stored under before
reviews covered packets of sibling episodes; the repository promotes them.
*/
export const PLAYTEST_PROMOTABLE_REVIEW_SCHEMAS = ["autodev-playtest-discovery-session-review-v1"] as const;

function sqlStrings(values: readonly string[]): string {
    return `(${values.map((value) => `'${value}'`).join(", ")})`;
}

/**
Match rows whose stored artifact declares one of the given schemas.
*/
export function storedSchemaIn(schemas: readonly string[]): string {
    return `JSONExtractString(payload_json, 'schema') IN ${sqlStrings(schemas)}`;
}

function schemaVersions(name: string, versions: readonly number[]): readonly string[] {
    return versions.map((version) => `autodev-playtest-${name}-v${String(version)}`);
}

/**
The ledger id of {@link PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS}.
*/
export const PLAYTEST_RETIRED_EXECUTION_MIGRATION_ID = "retire-unreadable-execution-evidence-v1" as const;

/**
One-time, idempotent retirement of evidence no product path can read.

Each deletion names the exact retired schemas it applies to, so a current
row, a visual row awaiting promotion and a row a later release wrote are
never matched. Batch schemas before v4 and episode schemas before v5
predate autonomous-visual runs and hold none. Each statement is a no-op once
applied, and the set runs only until the migration ledger records
{@link PLAYTEST_RETIRED_EXECUTION_MIGRATION_ID}. The repository then promotes
the surviving visual rows (see `PlaytestRepository.ensureSchema`).
*/
export const PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS: readonly string[] = [
    "DROP TABLE IF EXISTS playtest_cross_session_syntheses",
    "DROP TABLE IF EXISTS playtest_comparisons",
    "DROP TABLE IF EXISTS playtest_benchmarks",
    "DROP TABLE IF EXISTS playtest_experiments",
    `DELETE FROM ${PLAYTEST_BATCHES_TABLE} WHERE ${storedSchemaIn(schemaVersions("batch", [1, 2, 3]))}`,
    `DELETE FROM ${PLAYTEST_BATCHES_TABLE} WHERE ${storedSchemaIn(MIXED_MODE_BATCH_SCHEMAS)} ` +
        `AND JSONExtractString(payload_json, 'executionMode') != '${VISUAL_EXECUTION_MODE}'`,
    `DELETE FROM ${PLAYTEST_EPISODES_TABLE} WHERE ${storedSchemaIn(schemaVersions("episode", [1, 2, 3, 4]))}`,
    `DELETE FROM ${PLAYTEST_EPISODES_TABLE} WHERE ${storedSchemaIn(MIXED_MODE_EPISODE_SCHEMAS)} ` +
        `AND JSONExtractString(payload_json, 'executionProvenance', 'mode') != '${VISUAL_EXECUTION_MODE}'`,
    `DELETE FROM ${PLAYTEST_REVIEWS_TABLE} WHERE ${storedSchemaIn(schemaVersions("session-review", [1, 2, 3, 4, 5, 6]))}`,
    `DELETE FROM ${PLAYTEST_FINDINGS_TABLE} WHERE JSONExtractString(payload_json, 'identity', 'identitySchema') IN ` +
        sqlStrings(["", "autodev-playtest-finding-identity-v1"]),
    `ALTER TABLE ${PLAYTEST_EPISODES_TABLE} DROP COLUMN IF EXISTS scenario, DROP COLUMN IF EXISTS cohort, DROP COLUMN IF EXISTS seed`,
    `ALTER TABLE ${PLAYTEST_REVIEWS_TABLE} DROP COLUMN IF EXISTS rubric_hash`,
    `ALTER TABLE ${PLAYTEST_HUMAN_STUDIES_TABLE} DROP COLUMN IF EXISTS benchmark_id`,
    `ALTER TABLE ${PLAYTEST_HUMAN_SUMMARIES_TABLE} DROP COLUMN IF EXISTS benchmark_id`
];

/**
The ledger id of {@link PLAYTEST_RETIRED_DECISION_POLICY_STATEMENTS}.
*/
export const PLAYTEST_RETIRED_DECISION_POLICY_MIGRATION_ID = "retire-runtime-decision-policy-v1" as const;

/**
One-time, idempotent removal of the episode index column that named the
Runtime decision policy an episode ran under. Episodes are played by the
dispatched agent; the payload records that player, and no index names a
policy.
*/
export const PLAYTEST_RETIRED_DECISION_POLICY_STATEMENTS: readonly string[] = [`ALTER TABLE ${PLAYTEST_EPISODES_TABLE} DROP COLUMN IF EXISTS policy`];

/**
The ledger id of {@link PLAYTEST_RETIRED_FINDING_IDENTITY_STATEMENTS}.
*/
export const PLAYTEST_RETIRED_FINDING_IDENTITY_MIGRATION_ID = "retire-finding-identity-v2" as const;

/**
One-time, idempotent retirement of findings keyed by a game-owned mechanic
key. A finding's identity is now its workspace, symptom class and evidence
signature, which an earlier identity cannot be mapped onto, so those rows are
deleted; the finding's lifecycle column becomes its investigation status.
*/
export const PLAYTEST_RETIRED_FINDING_IDENTITY_STATEMENTS: readonly string[] = [
    `DELETE FROM ${PLAYTEST_FINDINGS_TABLE} WHERE JSONExtractString(payload_json, 'identity', 'identitySchema') IN ` +
        sqlStrings(["autodev-playtest-finding-identity-v2"]),
    `ALTER TABLE ${PLAYTEST_FINDINGS_TABLE} RENAME COLUMN IF EXISTS status TO investigation_status`
];

/**
The ledger id of {@link PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS}.
*/
export const PLAYTEST_REVISION_DEDUPLICATION_MIGRATION_ID = "revision-deduplication-window-v1" as const;

/**
One-time setting of the deduplication window on revisioned tables a database
created before their `CREATE TABLE` declared it: `CREATE TABLE IF NOT EXISTS`
leaves an existing table's settings as they were, so without this an older
database would keep every racing insert of one revision.
*/
export const PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS: readonly string[] = [
    PLAYTEST_FINDINGS_TABLE,
    PLAYTEST_FROZEN_BENCHMARKS_TABLE,
    PLAYTEST_REGISTERED_EXPERIMENTS_TABLE,
    PLAYTEST_BUILD_COMPARISONS_TABLE
].map((table) => `ALTER TABLE ${table} MODIFY SETTING non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}`);

/**
Idempotent DDL initialization; errors fail closed as typed unavailability.
*/
export async function ensurePlaytestSchema(endpoint: string, fetchImpl?: typeof fetch): Promise<void> {
    await Promise.all(
        PLAYTEST_SCHEMA_STATEMENTS.map(async (statement) => {
            try {
                await runParameterizedClickHouseStatement(
                    endpoint,
                    statement,
                    {},
                    {
                        ...(fetchImpl && { fetchImpl })
                    }
                );
            } catch (error) {
                throw new PlaytestSourceUnavailableError("failed to initialize Playtesting schema", error);
            }
        })
    );
    await Promise.all(
        PLAYTEST_ASSIGNMENT_SCHEMA_MIGRATIONS.map(async (statement) => {
            try {
                await runParameterizedClickHouseStatement(
                    endpoint,
                    statement,
                    {},
                    {
                        ...(fetchImpl && { fetchImpl })
                    }
                );
            } catch (error) {
                throw new PlaytestSourceUnavailableError("failed to apply Playtesting assignment schema migration", error);
            }
        })
    );
    await Promise.all(
        PLAYTEST_LAUNCH_INTENT_SCHEMA_MIGRATIONS.map(async (statement) => {
            try {
                await runParameterizedClickHouseStatement(
                    endpoint,
                    statement,
                    {},
                    {
                        ...(fetchImpl && { fetchImpl })
                    }
                );
            } catch (error) {
                throw new PlaytestSourceUnavailableError("failed to apply Playtesting launch-intent schema migration", error);
            }
        })
    );
    await Promise.all(
        PLAYTEST_REVIEW_SCHEMA_MIGRATIONS.map(async (statement) => {
            try {
                await runParameterizedClickHouseStatement(
                    endpoint,
                    statement,
                    {},
                    {
                        ...(fetchImpl && { fetchImpl })
                    }
                );
            } catch (error) {
                throw new PlaytestSourceUnavailableError("failed to apply Playtesting review schema migration", error);
            }
        })
    );
    await Promise.all(
        PLAYTEST_FINDING_SCHEMA_MIGRATIONS.map(async (statement) => {
            try {
                await runParameterizedClickHouseStatement(
                    endpoint,
                    statement,
                    {},
                    {
                        ...(fetchImpl && { fetchImpl })
                    }
                );
            } catch (error) {
                throw new PlaytestSourceUnavailableError("failed to apply Playtesting schema migration", error);
            }
        })
    );
    await applyOneTimeMigration(endpoint, PLAYTEST_RETIRED_EXECUTION_MIGRATION_ID, PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS, fetchImpl);
    await applyOneTimeMigration(endpoint, PLAYTEST_RETIRED_DECISION_POLICY_MIGRATION_ID, PLAYTEST_RETIRED_DECISION_POLICY_STATEMENTS, fetchImpl);
    await applyOneTimeMigration(endpoint, PLAYTEST_RETIRED_FINDING_IDENTITY_MIGRATION_ID, PLAYTEST_RETIRED_FINDING_IDENTITY_STATEMENTS, fetchImpl);
    await applyOneTimeMigration(endpoint, PLAYTEST_REVISION_DEDUPLICATION_MIGRATION_ID, PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS, fetchImpl);
}

/**
Apply one ledger-recorded migration unless the ledger already holds it.

The statements run in order, because a row deletion must land before the
columns it reads are dropped. The id is recorded only after every statement
succeeded; concurrent first starts may both apply it, which the statements
tolerate because each is idempotent.
*/
async function applyOneTimeMigration(endpoint: string, migrationId: string, statements: readonly string[], fetchImpl?: typeof fetch): Promise<void> {
    const options = { ...(fetchImpl && { fetchImpl }) };
    try {
        const applied = await runParameterizedClickHouseStatement(
            endpoint,
            `SELECT migration_id FROM ${PLAYTEST_SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = {migrationId:String} LIMIT 1 FORMAT JSONEachRow`,
            { migrationId },
            options
        );
        if (applied.trim().length > 0) return;
        for (const statement of statements) {
            // eslint-disable-next-line no-await-in-loop -- each statement depends on the previous one having applied.
            await runParameterizedClickHouseStatement(endpoint, statement, {}, options);
        }
        const record = { migration_id: migrationId, applied_at: toClickHouseDateTime(new Date().toISOString()) };
        await runParameterizedClickHouseStatement(
            endpoint,
            `INSERT INTO ${PLAYTEST_SCHEMA_MIGRATIONS_TABLE} FORMAT JSONEachRow`,
            {},
            {
                ...options,
                body: JSON.stringify(record) + "\n"
            }
        );
    } catch (error) {
        throw new PlaytestSourceUnavailableError(`failed to apply the Playtesting migration ${migrationId}`, error);
    }
}
