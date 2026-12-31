import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const RUNTIME_ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
A process that installs the test exporters and records a commit, with the
live receiver's endpoint still in its environment.
*/
const PRODUCER = `
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  AggregationTemporality,
  InMemoryMetricExporter
} from "@opentelemetry/sdk-metrics";
const telemetry = await import("./src/router/telemetry.ts");
const spans = new InMemorySpanExporter();
const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
telemetry.setTelemetryExporter(spans);
telemetry.setTelemetryMetricExporterForTest(metrics);
const recorded = telemetry.recordGitCommit({
  commit: "f".repeat(40),
  filesChanged: 1,
  filesAdded: 1,
  filesDeleted: 0,
  linesAdded: 3,
  linesRemoved: 0,
  workspace: { key: "ws-isolation-fixture" }
});
telemetry.ensureOtelInitialized().startSpan("fixture").end();
await telemetry.flushTelemetryMetrics();
process.stdout.write(JSON.stringify({
  recorded,
  otlp: telemetry.isOtlpExporterInstalled(),
  spans: spans.getFinishedSpans().length,
  metricBatches: metrics.getMetrics().length
}));
`;

test("test exporters keep a producer with an inherited OTLP endpoint from exporting", async () => {
    const received: string[] = [];
    const receiver = createServer((request, response) => {
        received.push(request.url ?? "");
        request.resume();
        request.on("end", () => response.writeHead(200).end("{}"));
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const { port } = receiver.address() as AddressInfo;
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-telemetry-isolation-"));
    try {
        const child = spawn(process.execPath, ["--input-type=module", "-e", PRODUCER], {
            cwd: RUNTIME_ROOT,
            env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                CODEX_HOME: codexHome,
                OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`
            },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        const [exitCode] = (await once(child, "close")) as [number | null];
        assert.equal(exitCode, 0, stderr);
        assert.deepEqual(JSON.parse(stdout), {
            recorded: "recorded",
            otlp: false,
            spans: 1,
            metricBatches: 1
        });
        assert.deepEqual(received, [], "nothing reached the OTLP receiver");
    } finally {
        receiver.close();
        rmSync(codexHome, { recursive: true, force: true });
    }
});
