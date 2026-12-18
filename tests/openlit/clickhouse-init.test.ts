import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const initScript = join(repositoryRoot, "config", "openlit", "assets", "clickhouse-init.sh");
const metricColumns = [
    "`ResourceAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(1))",
    "`ResourceSchemaUrl` String CODEC(ZSTD(1))",
    "`ScopeName` String CODEC(ZSTD(1))",
    "`ScopeVersion` String CODEC(ZSTD(1))",
    "`ScopeAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(1))",
    "`ScopeDroppedAttrCount` UInt32 CODEC(ZSTD(1))",
    "`ScopeSchemaUrl` String CODEC(ZSTD(1))",
    "`ServiceName` LowCardinality(String) CODEC(ZSTD(1))",
    "`MetricName` String CODEC(ZSTD(1))",
    "`MetricDescription` String CODEC(ZSTD(1))",
    "`MetricUnit` String CODEC(ZSTD(1))",
    "`Attributes` Map(LowCardinality(String), String) CODEC(ZSTD(1))",
    "`StartTimeUnix` DateTime64(9) CODEC(Delta(8), ZSTD(1))",
    "`TimeUnix` DateTime64(9) CODEC(Delta(8), ZSTD(1))"
];
const metricIndexes = [
    "INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1",
    "INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1",
    "INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1",
    "INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1",
    "INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1",
    "INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1"
];
const metricValueColumns = ["`Value` Float64 CODEC(ZSTD(1))"];
const metricFlagsColumn = "`Flags` UInt32 CODEC(ZSTD(1))";
const metricExemplarColumns = [
    "`Exemplars.FilteredAttributes` Array(Map(LowCardinality(String), String)) CODEC(ZSTD(1))",
    "`Exemplars.TimeUnix` Array(DateTime64(9)) CODEC(ZSTD(1))",
    "`Exemplars.Value` Array(Float64) CODEC(ZSTD(1))",
    "`Exemplars.SpanId` Array(String) CODEC(ZSTD(1))",
    "`Exemplars.TraceId` Array(String) CODEC(ZSTD(1))"
];
const metricHistogramMetadataColumns = [
    "`Min` Float64 CODEC(ZSTD(1))",
    "`Max` Float64 CODEC(ZSTD(1))",
    "`AggregationTemporality` Int32 CODEC(ZSTD(1))"
];
const metricTableOptions = [
    "ENGINE = MergeTree",
    "PARTITION BY toDate(TimeUnix)",
    "ORDER BY (ServiceName, MetricName, Attributes, toUnixTimestamp64Nano(TimeUnix))",
    "TTL toDateTime(TimeUnix) + toIntervalHour(730)",
    "SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1"
];
const metricTableNames = [
    "otel_metrics_gauge",
    "otel_metrics_sum",
    "otel_metrics_histogram",
    "otel_metrics_summary",
    "otel_metrics_exponential_histogram"
];

test("ClickHouse initialization applies shared metric columns and indexes to every point table", () => {
    const temporary = mkdtempSync(join(tmpdir(), "autodev-clickhouse-init-"));
    const binDirectory = join(temporary, "bin");
    mkdirSync(binDirectory);
    const fakeClient = join(binDirectory, "clickhouse-client");
    writeFileSync(
        fakeClient,
        String.raw`#!/usr/bin/env bash
for argument in "$@"; do
    if [[ "$argument" == *"CREATE "* ]]; then
        printf '%s\n' "$argument" >&2
    fi
done
`,
        { mode: 0o700 }
    );

    try {
        const result = spawnSync("bash", [initScript], {
            cwd: repositoryRoot,
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: [binDirectory, process.env.PATH ?? ""].join(":"),
                CLICKHOUSE_DATABASE: "autodev_test"
            }
        });
        assert.equal(result.status, 0, result.stderr);
        const statements = result.stderr
            .split(/(?=CREATE (?:DATABASE|TABLE|MATERIALIZED VIEW))/u)
            .map((statement) => statement.trim())
            .filter((statement) => statement.startsWith("CREATE "));
        const metricTables = statements.filter((statement) => statement.startsWith("CREATE TABLE IF NOT EXISTS otel_metrics_"));

        assert.deepEqual(
            metricTables.map((statement) => /^CREATE TABLE IF NOT EXISTS (\S+)/u.exec(statement)?.[1]),
            metricTableNames
        );
        for (const statement of metricTables) {
            for (const column of metricColumns) assert.equal(statement.split(column).length - 1, 1, column);
            for (const index of metricIndexes) assert.equal(statement.split(index).length - 1, 1, index);
            for (const option of metricTableOptions) assert.equal(statement.split(option).length - 1, 1, option);
        }
        for (const tableName of ["otel_metrics_gauge", "otel_metrics_sum"]) {
            const statement = metricTables.find((metricTable) => metricTable.includes(`CREATE TABLE IF NOT EXISTS ${tableName}`));
            assert.ok(statement, `${tableName} SQL statement should exist`);
            for (const column of metricValueColumns) assert.equal(statement.split(column).length - 1, 1, column);
            for (const column of metricExemplarColumns) assert.equal(statement.split(column).length - 1, 1, column);
        }
        for (const tableName of ["otel_metrics_histogram", "otel_metrics_exponential_histogram"]) {
            const statement = metricTables.find((metricTable) => metricTable.includes(`CREATE TABLE IF NOT EXISTS ${tableName}`));
            assert.ok(statement, `${tableName} SQL statement should exist`);
            for (const column of metricExemplarColumns) assert.equal(statement.split(column).length - 1, 1, column);
            for (const column of metricHistogramMetadataColumns) assert.equal(statement.split(column).length - 1, 1, column);
            assert.match(statement, /`AggregationTemporality` Int32 CODEC\(ZSTD\(1\)\),\s+INDEX idx_res_attr_key/u);
        }
        for (const statement of metricTables) assert.equal(statement.split(metricFlagsColumn).length - 1, 1, metricFlagsColumn);
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
});
