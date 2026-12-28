import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { claudeCodeHeadersHelperCommand, claudeCodeTelemetryDrift, reconcileClaudeCodeTelemetry } from "../src/platform/claude-code-telemetry.ts";

const HELPER = claudeCodeHeadersHelperCommand("/Users/operator/.autodev");
const TELEMETRY_MODULE = fileURLToPath(new URL("../src/platform/claude-code-telemetry.ts", import.meta.url));
const EXPECTED_MANAGED_ENVIRONMENT = {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318"
};

function withSettingsPath<T>(run: (settingsPath: string, home: string) => T): T {
    const home = mkdtempSync(path.join(tmpdir(), "claude-telemetry-"));
    try {
        return run(path.join(home, ".claude", "settings.json"), home);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

test("the headers helper runs the installed helper through the hook launcher", () => {
    assert.equal(HELPER, "'/Users/operator/.autodev/hooks/run-autodev-hook.sh' '/Users/operator/.autodev/src/platform/claude-code-telemetry.ts'");
});

test("an empty settings file gains the native exporter and nothing content-bearing", () =>
    withSettingsPath((settingsPath) => {
        const conflicts = reconcileClaudeCodeTelemetry(settingsPath, HELPER);
        assert.deepEqual(conflicts, []);
        const serialized = readFileSync(settingsPath, "utf8");
        const settings = JSON.parse(serialized) as { env: Record<string, string>; otelHeadersHelper: string };
        assert.deepEqual(settings.env, EXPECTED_MANAGED_ENVIRONMENT);
        assert.equal(settings.otelHeadersHelper, HELPER);
        assert.ok(!serialized.includes("Bearer"), "a credential was written");
        for (const key of ["OTEL_LOG_USER_PROMPTS", "OTEL_LOG_TOOL_DETAILS", "OTEL_LOG_TOOL_CONTENT", "OTEL_LOG_RAW_API_BODIES"])
            assert.ok(!serialized.includes(key), key);
    }));

test("operator settings are preserved and operator values are reported, not overwritten", () =>
    withSettingsPath((settingsPath) => {
        const existing = {
            theme: "dark",
            env: {
                OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example:4318",
                OTEL_LOG_USER_PROMPTS: "1",
                OTEL_LOG_TOOL_DETAILS: "0",
                UNRELATED: "kept"
            }
        };
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`);

        const beforeDrift = claudeCodeTelemetryDrift(settingsPath, HELPER);
        assert.deepEqual(new Set(beforeDrift.conflicts), new Set(["env.OTEL_EXPORTER_OTLP_ENDPOINT", "env.OTEL_LOG_USER_PROMPTS"]));
        // Drift check is read-only and does not mutate the file on disk.
        assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), existing);

        const conflicts = reconcileClaudeCodeTelemetry(settingsPath, HELPER);
        const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { theme: string; env: Record<string, string> };
        assert.equal(settings.theme, "dark");
        assert.equal(settings.env.UNRELATED, "kept");
        assert.equal(settings.env.OTEL_EXPORTER_OTLP_ENDPOINT, "http://collector.example:4318");
        assert.equal(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
        assert.deepEqual(new Set(conflicts), new Set(["env.OTEL_EXPORTER_OTLP_ENDPOINT", "env.OTEL_LOG_USER_PROMPTS"]));
        assert.deepEqual(claudeCodeTelemetryDrift(settingsPath, HELPER).missing, []);
    }));

test("a malformed settings document is refused rather than replaced", () =>
    withSettingsPath((settingsPath) => {
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        for (const malformed of ["[]\n", '{"env":"x"}\n']) {
            writeFileSync(settingsPath, malformed);
            assert.throws(() => reconcileClaudeCodeTelemetry(settingsPath, HELPER));
            assert.throws(() => claudeCodeTelemetryDrift(settingsPath, HELPER));
            assert.equal(readFileSync(settingsPath, "utf8"), malformed);
        }
    }));

test("reconcile writes once, then the drift check is clean and idempotent", () =>
    withSettingsPath((settingsPath) => {
        assert.deepEqual(claudeCodeTelemetryDrift(settingsPath, HELPER).missing, [
            ...Object.keys(EXPECTED_MANAGED_ENVIRONMENT).map((key) => `env.${key}`),
            "otelHeadersHelper"
        ]);
        assert.deepEqual(reconcileClaudeCodeTelemetry(settingsPath, HELPER), []);
        const first = readFileSync(settingsPath, "utf8");
        assert.deepEqual(claudeCodeTelemetryDrift(settingsPath, HELPER), {
            missing: [],
            conflicts: []
        });
        reconcileClaudeCodeTelemetry(settingsPath, HELPER);
        assert.equal(readFileSync(settingsPath, "utf8"), first);
    }));

test("the headers helper reads the receiver key from the private secret file only", () => {
    const home = mkdtempSync(path.join(tmpdir(), "otel-headers-"));
    try {
        const secretFile = path.join(home, "openlit-secrets.env");
        const runHelper = () =>
            spawnSync(process.execPath, [TELEMETRY_MODULE], {
                env: {
                    HOME: home,
                    AUTODEV_OPENLIT_SECRET_FILE: secretFile
                },
                encoding: "utf8"
            });

        const missing = runHelper();
        assert.equal(missing.status, 1);
        assert.equal(missing.stdout, "");
        assert.match(missing.stderr, /OpenLIT OTLP key is not available/u);

        writeFileSync(secretFile, "OPENLIT_OTLP_API_KEY=fixture-receiver-key\n", {
            mode: 0o600
        });
        const configured = runHelper();
        assert.equal(configured.status, 0, configured.stderr);
        assert.deepEqual(JSON.parse(configured.stdout), { Authorization: "Bearer fixture-receiver-key" });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
