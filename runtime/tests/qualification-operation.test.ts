import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTROL_API_QUALIFICATION_SCHEMA_ID } from "@simulatorlife/autodev-core";

import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { QUALIFICATION_UNINSTALLED_GENERATION } from "../src/qualification/generation.ts";
import { qualificationRunFile, writeQualificationRun } from "../src/qualification/store.ts";
import { autodevStateHome } from "../src/shared/autodev-home.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const NAME_COLLATOR = new Intl.Collator("en");

function scopedEnvironment(root: string): NodeJS.ProcessEnv {
    return {
        ...process.env,
        HOME: root,
        CODEX_HOME: path.join(root, ".codex"),
        AUTODEV_HOME: path.join(root, ".autodev"),
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "qualification-operation-test"
    };
}

async function cliResult(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    argv: string[]
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await cli.serve(argv, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), status };
}

async function readThroughAllSurfaces(cli: ReturnType<typeof createAutoDevelopmentCli>) {
    const httpResponse = await cli.fetch(new Request("http://autodev.test/get-qualification-status"));
    assert.equal(httpResponse.status, 200);
    const httpEnvelope = (await httpResponse.json()) as { readonly data: unknown };

    const cliOutput = await cliResult(cli, ["get-qualification-status", "--json"]);
    assert.equal(cliOutput.status, 0);
    const cliEnvelope = JSON.parse(cliOutput.output) as { readonly ok?: boolean; readonly data?: unknown };
    const cliData = cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope;

    const mcpResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "get-qualification-status", arguments: {} }
            })
        })
    );
    assert.equal(mcpResponse.status, 200);
    const mcpEnvelope = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpEnvelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);

    const result = {
        http: httpEnvelope.data,
        cli: cliData,
        mcp: JSON.parse(textContent)
    };
    assert.deepEqual(result.cli, result.http);
    assert.deepEqual(result.mcp, result.http);
    return result.http as {
        readonly schema: string;
        readonly readOnly: true;
        readonly generation: string | null;
        readonly stale: boolean;
        readonly run: unknown;
    };
}

test("qualification status has the same CLI, MCP and HTTP result", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualification-operation-"));
    try {
        const environment = scopedEnvironment(root);
        const cli = createAutoDevelopmentCli({ environment });
        const absent = await readThroughAllSurfaces(cli);
        assert.equal(absent.schema, CONTROL_API_QUALIFICATION_SCHEMA_ID);
        assert.equal(absent.readOnly, true);
        assert.equal(absent.generation, QUALIFICATION_UNINSTALLED_GENERATION);
        assert.equal(absent.stale, false);
        assert.equal(absent.run, null);

        const observedAt = "2026-12-10T12:00:00.000Z";
        const run = {
            runId: "qualification-parity-run",
            generation: "previous-runtime-generation",
            startedAt: observedAt,
            completedAt: "2026-12-10T12:01:00.000Z",
            status: "passed" as const,
            areas: ["runtime" as const],
            counts: { passed: 1, failed: 0, blocked: 0, unsupported: 0, untested: 0 },
            checks: [
                {
                    id: "runtime-generation",
                    area: "runtime" as const,
                    title: "Installed Runtime generation",
                    status: "passed" as const,
                    generation: "previous-runtime-generation",
                    observedAt,
                    detail: "The prior generation was observed."
                }
            ]
        };
        writeQualificationRun(autodevStateHome(environment), run);
        const recorded = await readThroughAllSurfaces(cli);
        assert.equal(recorded.stale, true);
        assert.deepEqual(recorded.run, run);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("direct MCP schemas keep strict input validation for empty and nonempty operations", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualification-invalid-input-"));
    try {
        const cli = createAutoDevelopmentCli({ environment: scopedEnvironment(root) });
        const cases = [
            {
                name: "get-qualification-status",
                route: "/get-qualification-status?unexpected=true",
                argv: ["get-qualification-status", "--unexpected", "true"],
                inputProperties: []
            },
            {
                name: "get-control-api-contract",
                route: "/get-control-api-contract?unexpected=true",
                argv: ["get-control-api-contract", "--unexpected", "true"],
                inputProperties: []
            },
            {
                name: "list-recent-sessions",
                route: "/list-recent-sessions?unexpected=true",
                argv: ["list-recent-sessions", "--unexpected", "true"],
                inputProperties: ["limit"]
            }
        ] as const;

        const toolListResponse = await cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
            })
        );
        assert.equal(toolListResponse.status, 200);
        const toolList = (await toolListResponse.json()) as {
            readonly result?: {
                readonly tools?: readonly {
                    readonly name: string;
                    readonly inputSchema?: {
                        readonly properties?: Record<string, unknown>;
                        readonly additionalProperties?: boolean;
                    };
                }[];
            };
        };

        for (const operation of cases) {
            const cliInvocation = await cliResult(cli, [...operation.argv]);
            assert.notEqual(cliInvocation.status, 0, `${operation.name} CLI rejects unknown arguments`);

            const httpResponse = await cli.fetch(new Request(`https://autodev.test${operation.route}`));
            assert.equal(httpResponse.status, 400, `${operation.name} HTTP rejects unknown arguments`);

            const tool = toolList.result?.tools?.find((candidate) => candidate.name === operation.name);
            assert.deepEqual(
                Object.keys(tool?.inputSchema?.properties ?? {}).toSorted(NAME_COLLATOR.compare),
                [...operation.inputProperties].toSorted(NAME_COLLATOR.compare)
            );
            assert.equal(tool?.inputSchema?.additionalProperties, false, `${operation.name} MCP schema is strict`);

            const mcpResponse = await cli.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        method: "tools/call",
                        params: { name: operation.name, arguments: { unexpected: true } }
                    })
                })
            );
            assert.equal(mcpResponse.status, 200);
            const mcpEnvelope = (await mcpResponse.json()) as {
                readonly result?: { readonly isError?: boolean };
            };
            assert.equal(mcpEnvelope.result?.isError, true, `${operation.name} MCP rejects unknown arguments`);
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an unreadable qualification journal keeps its sanitized Incur operation error", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualification-unavailable-"));
    try {
        const environment = scopedEnvironment(root);
        const file = qualificationRunFile(autodevStateHome(environment));
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "{ invalid", "utf8");

        const cli = createAutoDevelopmentCli({ environment });
        const response = await cli.fetch(new Request("http://autodev.test/get-qualification-status"));
        const envelope = (await response.json()) as {
            readonly error?: { readonly code?: string; readonly message?: string };
        };
        assert.equal(envelope.error?.code, "autodev_control_qualification_unavailable");
        assert.equal(envelope.error?.message, "The recorded qualification run is unreadable.");
        assert.doesNotMatch(JSON.stringify(envelope), /qualification-unavailable|invalid JSON/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
