import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { gatewayToolChecks } from "../src/qualification/checks/gateway-tools.ts";
import { runQualification } from "../src/qualification/runner.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { createWorkspaceCatalogFixture, type GatewayFixtureCall, startLocalGatewayFixture } from "./support/local-gateway-fixture.ts";

const PROBED_TOOLS = {
    filesystem: "list_allowed_directories",
    commands: "git_head",
    lsp: "lsp_server_status",
    "code-graph": "graph_status",
    "cocoindex-code": "search"
};

const HEALTHY_ANSWERS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    filesystem: { content: "/fixture/private" },
    commands: { status: "succeeded", stdout: "fixture-private" },
    lsp: { servers: [] },
    "code-graph": { state: "indexing" },
    "cocoindex-code": { success: true, results: [] }
};

function json(answer: Readonly<Record<string, unknown>>): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(answer) }] };
}

/**
A catalogue with one checkout, and the verdict of every tool check by server.
*/
function toolFixture(directory: string, { platform = "darwin", hasCheckout = true }: { platform?: NodeJS.Platform; hasCheckout?: boolean } = {}) {
    const checkout = path.join(realpathSync(directory), "project");
    mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const fixture = createWorkspaceCatalogFixture(directory, [
        { id: "owner/disabled", baseBranch: "main", enabled: false, agentRoles: null, localPath: checkout },
        { id: "owner/project", baseBranch: "main", enabled: true, agentRoles: null, ...(hasCheckout && { localPath: checkout }) }
    ]);
    const qualify = async () => {
        const run = await runQualification({
            codexHome: fixture.codexHome,
            home: fixture.home,
            stateHome: path.join(fixture.root, "state"),
            repositoryRoot: fixture.repository,
            environment: {},
            platform,
            checks: gatewayToolChecks,
            resume: false
        });
        return new Map(run.checks.map((check) => [check.id.replace("gateway.tool-call.", ""), check]));
    };
    return { ...fixture, checkout, qualify };
}

test("each local tool is qualified by a real granted call, and the report keeps the answer out", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-calls-"));
    const fixture = toolFixture(directory.path);
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, ({ server }) => json(HEALTHY_ANSWERS[server]!));
    t.after(() => gateway.close());

    const verdicts = await fixture.qualify();
    assert.deepEqual(verdicts.keys().toArray(), Object.keys(PROBED_TOOLS));
    for (const [server, check] of verdicts) {
        assert.equal(check.status, "passed", `${server}: ${check.detail ?? ""}`);
        assert.match(check.detail ?? "", /in owner\/project answered after [\d,]+ ms\.$/u);
    }
    const report = JSON.stringify(verdicts.values().toArray());
    assert.ok(!report.includes("private") && !report.includes(fixture.root), "no answer or path reaches the report");
    assert.deepEqual(
        gateway.calls.map(({ server, workspace }) => ({ server, workspace })),
        Object.keys(PROBED_TOOLS).map((server) => ({ server, workspace: fixture.checkout })),
        "one call each, bound to the enabled workspace"
    );
    assert.ok(gateway.calls.every(({ role }) => role !== "orchestrator"));
    const search = gateway.calls.find(({ server }) => server === "cocoindex-code");
    assert.equal(search?.arguments.refresh_index, false, "a check never refreshes the index");
});

test("a tool that answers with a failure is failed, whether MCP or the tool itself says so", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-failures-"));
    const fixture = toolFixture(directory.path);
    const answers: Readonly<Record<string, (call: GatewayFixtureCall) => CallToolResult>> = {
        filesystem: () => ({ ...json({ secret: "fixture-private" }), isError: true }),
        commands: () => json({ status: "failed" }),
        lsp: () => json({ servers: [] }),
        "code-graph": () => json({ state: "failed" }),
        "cocoindex-code": () => ({ content: [{ type: "text", text: "not JSON" }] })
    };
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => answers[call.server]!(call));
    t.after(() => gateway.close());

    const verdicts = await fixture.qualify();
    assert.deepEqual(
        Array.from(verdicts, ([server, { status }]) => [server, status]),
        [
            ["filesystem", "failed"],
            ["commands", "failed"],
            ["lsp", "passed"],
            ["code-graph", "failed"],
            ["cocoindex-code", "failed"]
        ]
    );
    assert.ok(!JSON.stringify(verdicts.values().toArray()).includes("private"));
});

test("a call that never reached its tool is not reported as a working or broken one", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-refusals-"));
    const statuses = async (fixture: ReturnType<typeof toolFixture>) =>
        new Set(Array.from((await fixture.qualify()).values(), ({ status }) => status));
    const fixture = toolFixture(directory.path);
    assert.deepEqual(await statuses(fixture), new Set(["blocked"]), "no gateway is installed");
    assert.deepEqual(await statuses(toolFixture(directory.path, { platform: "linux" })), new Set(["unsupported"]));
    assert.deepEqual(await statuses(toolFixture(directory.path, { hasCheckout: false })), new Set(["untested"]));

    const { lsp: _unpublished, ...published } = PROBED_TOOLS;
    const installed = toolFixture(directory.path);
    const gateway = await startLocalGatewayFixture(installed.codexHome, published, ({ server }) => json(HEALTHY_ANSWERS[server]!));
    t.after(() => gateway.close());
    const verdicts = await installed.qualify();
    assert.equal(verdicts.get("lsp")?.status, "failed", "an installed gateway must publish the surface");
    assert.equal(verdicts.get("filesystem")?.status, "passed");

    await gateway.close();
    writeFileSync(path.join(mcpGatewayDirectory(installed.codexHome), "gateway.json"), JSON.stringify({ mcpPort: 1 }), { mode: 0o600 });
    assert.deepEqual(await statuses(installed), new Set(["blocked"]), "a gateway that does not answer proves nothing about its tools");
});
