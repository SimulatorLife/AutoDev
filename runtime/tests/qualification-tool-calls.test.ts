import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { gatewayScopeChecks, gatewayToolChecks, type ToolScopeSelection } from "../src/qualification/checks/gateway-tools.ts";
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

type Answer = Readonly<Record<string, unknown>>;

const COMMIT = "c0ffee".padEnd(40, "0");

function healthyAnswer({ server, workspace }: GatewayFixtureCall): Answer {
    const answers: Readonly<Record<string, Answer>> = {
        filesystem: { content: `Allowed directories:\n${workspace ?? ""}\n/fixture/private` },
        commands: { status: "succeeded", stdout: `${COMMIT}\n` },
        lsp: { servers: [{ id: "typescript", status: "available", command: "fixture-private" }] },
        "code-graph": { state: "ready", files: 1996, root: "/fixture/private" },
        "cocoindex-code": { success: true, results: [{ path: "fixture-private" }] }
    };
    return answers[server]!;
}

function json(answer: Answer): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(answer) }] };
}

interface ToolFixtureOptions {
    readonly platform?: NodeJS.Platform;
    readonly hasCheckout?: boolean;
    /**
    Enabled catalogue entries listed before the one that works.
    */
    readonly earlier?: readonly Answer[];
}

/**
A catalogue with one checkout, and the verdict of every tool check by server.
*/
function toolFixture(directory: string, { platform = "darwin", hasCheckout = true, earlier = [] }: ToolFixtureOptions = {}) {
    const checkout = path.join(realpathSync(directory), "project");
    mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const fixture = createWorkspaceCatalogFixture(directory, [
        { id: "owner/disabled", baseBranch: "main", enabled: false, agentRoles: null, localPath: checkout },
        ...earlier.map((entry) => ({ baseBranch: "main", enabled: true, agentRoles: null, localPath: checkout, ...entry })),
        { id: "owner/project", baseBranch: "main", enabled: true, agentRoles: null, ...(hasCheckout && { localPath: checkout }) }
    ]);
    const qualify = async (selection?: ToolScopeSelection) => {
        const source = { repositoryRoot: fixture.repository, environment: {}, home: fixture.home };
        const run = await runQualification({
            codexHome: fixture.codexHome,
            ...source,
            stateHome: path.join(fixture.root, "state"),
            platform,
            checks: selection ? gatewayScopeChecks(selection, source) : gatewayToolChecks,
            resume: false
        });
        return new Map(run.checks.map((check) => [selection ? check.title : check.id.replace("gateway.tool-call.", ""), check]));
    };
    return { ...fixture, checkout, qualify };
}

test("each local tool is qualified by a real granted call, and the report keeps the answer out", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-calls-"));
    const fixture = toolFixture(directory.path);
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => json(healthyAnswer(call)));
    t.after(() => gateway.close());

    const verdicts = await fixture.qualify();
    assert.deepEqual(verdicts.keys().toArray(), Object.keys(PROBED_TOOLS));
    for (const [server, check] of verdicts) {
        assert.equal(check.status, "passed", `${server}: ${check.detail ?? ""}`);
        assert.match(
            check.detail ?? "",
            /in owner\/project answered after [\d,]+ ms: [^.]+\. The server declares version 1\.0\.0; tool schema [0-9a-f]{12}\.$/u
        );
    }
    const report = JSON.stringify(verdicts.values().toArray());
    assert.match(verdicts.get("code-graph")?.detail ?? "", /holds 1,996 files/u);
    assert.ok(!report.includes(COMMIT));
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

test("a verdict tells two versions of a tool's schema apart, though the server's version is the same", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-schemas-"));
    const fixture = toolFixture(directory.path);
    const schemaOf = async (inputSchema: z.ZodObject) => {
        const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => json(healthyAnswer(call)), { inputSchema });
        t.after(() => gateway.close());
        const { detail = "" } = (await fixture.qualify()).get("commands")!;
        return /version 1\.0\.0; tool schema ([0-9a-f]{12})\./u.exec(detail)?.[1];
    };
    const [first, reordered, changed] = [
        await schemaOf(z.looseObject({ cwd: z.string().optional(), limit: z.number().optional() })),
        await schemaOf(z.looseObject({ limit: z.number().optional(), cwd: z.string().optional() })),
        await schemaOf(z.looseObject({ cwd: z.string().optional() }))
    ];
    assert.ok(first);
    assert.equal(reordered, first, "the order fields are declared in changes nothing");
    assert.notEqual(changed, first);
});

test("a tool that answers with a failure is failed, whether MCP or the tool itself says so", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-failures-"));
    const fixture = toolFixture(directory.path);
    const answers: Readonly<Record<string, (call: GatewayFixtureCall) => CallToolResult>> = {
        filesystem: () => ({ ...json({ secret: "fixture-private" }), isError: true }),
        commands: () => json({ status: "failed" }),
        lsp: () => json({ servers: "unknown" }),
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
            ["lsp", "failed"],
            ["code-graph", "failed"],
            ["cocoindex-code", "failed"]
        ]
    );
    assert.ok(!JSON.stringify(verdicts.values().toArray()).includes("private"));
});

test("an answer that shows the tool cannot do its work yet is neither working nor broken", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-not-ready-"));
    const fixture = toolFixture(directory.path);
    const answers: Readonly<Record<string, Answer>> = {
        // Another directory is not evidence for this workspace.
        filesystem: { content: `Allowed directories:\n${fixture.checkout}-other` },
        commands: { status: "running", idempotencyKey: "fixture" },
        lsp: { servers: [], unavailable_servers: [{ id: "typescript" }] },
        "code-graph": { state: "indexing" },
        "cocoindex-code": { success: true, results: [] }
    };
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, ({ server }) => json(answers[server]!));
    t.after(() => gateway.close());
    const verdicts = await fixture.qualify();
    assert.deepEqual(
        Array.from(verdicts, ([server, { status }]) => [server, status]),
        [
            ["filesystem", "failed"],
            ["commands", "blocked"],
            ["lsp", "blocked"],
            ["code-graph", "blocked"],
            ["cocoindex-code", "blocked"]
        ]
    );
    assert.match(verdicts.get("code-graph")?.detail ?? "", /answered after [\d,]+ ms, but the graph is not built yet\./u);
});

test("a workspace that cannot be used does not stop a later one from being tested, and the verdict names it", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-scopes-"));
    const fixture = toolFixture(directory.path, {
        earlier: [
            { id: "owner/no-roles", agentRoles: [] },
            { id: "owner/stale", localPath: path.join(directory.path, "removed") }
        ]
    });
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => json(healthyAnswer(call)));
    t.after(() => gateway.close());
    const verdicts = await fixture.qualify();
    for (const [server, { status, detail = "" }] of verdicts) {
        assert.equal(status, "passed", `${server}: ${detail}`);
        assert.match(detail, /in owner\/project answered/u);
        assert.match(
            detail,
            /Not covered: owner\/no-roles grants no delegated role the tool; the gateway did not admit the checkout of owner\/stale\.$/u
        );
    }
    assert.ok(gateway.calls.every(({ workspace }) => workspace === fixture.checkout));
});

test("a gateway that turns the Runtime's credentials away is broken, not unreachable", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-credentials-"));
    const fixture = toolFixture(directory.path);
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => json(healthyAnswer(call)), { refuses: ["lsp"] });
    t.after(() => gateway.close());
    const verdicts = await fixture.qualify();
    assert.equal(verdicts.get("lsp")?.status, "failed");
    assert.match(verdicts.get("lsp")?.detail ?? "", /refused the Runtime's own credentials/u);
    assert.equal(verdicts.get("commands")?.status, "passed");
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
    const gateway = await startLocalGatewayFixture(installed.codexHome, published, (call) => json(healthyAnswer(call)));
    t.after(() => gateway.close());
    const verdicts = await installed.qualify();
    assert.equal(verdicts.get("lsp")?.status, "failed", "an installed gateway must publish the surface");
    assert.equal(verdicts.get("filesystem")?.status, "passed");

    await gateway.close();
    writeFileSync(path.join(mcpGatewayDirectory(installed.codexHome), "gateway.json"), JSON.stringify({ mcpPort: 1 }), { mode: 0o600 });
    assert.deepEqual(await statuses(installed), new Set(["blocked"]), "a gateway that does not answer proves nothing about its tools");
});

test("an operator can have every tool called as each role that has it, in each workspace", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-matrix-"));
    const fixture = toolFixture(directory.path, {
        earlier: [
            { id: "owner/one-role", agentRoles: ["explorer"] },
            { id: "owner/remote", localPath: undefined },
            { id: "owner/stale", agentRoles: ["explorer"], localPath: path.join(directory.path, "removed") }
        ]
    });
    const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) =>
        json(call.role === "worker" && call.server === "code-graph" ? { state: "indexing" } : healthyAnswer(call))
    );
    t.after(() => gateway.close());

    const verdicts = await fixture.qualify({});
    // The explorer has no Commands tool, so its absence is not a verdict.
    assert.equal(verdicts.get("filesystem for explorer in owner/one-role")?.status, "passed");
    assert.ok(!verdicts.has("commands for explorer in owner/one-role") && !verdicts.has("filesystem for worker in owner/one-role"));
    assert.equal(verdicts.get("The local code tools in owner/remote")?.status, "untested");
    assert.equal(verdicts.get("filesystem for explorer in owner/stale")?.status, "blocked");
    // One role's tool can be unready while another's works in the same workspace.
    assert.equal(verdicts.get("code-graph for worker in owner/project")?.status, "blocked");
    assert.equal(verdicts.get("code-graph for explorer in owner/project")?.status, "passed");
    assert.match(
        verdicts.get("commands for worker in owner/project")?.detail ?? "",
        /commit\. The server declares version 1\.0\.0; tool schema [0-9a-f]{12}\. Asked again, it took [\d,]+ ms\. Asked four times at once, the slowest took [\d,]+ ms\.$/u
    );
    const ids = Array.from(verdicts.values(), ({ id }) => id);
    assert.equal(new Set(ids).size, verdicts.size);
    assert.ok(gateway.calls.every(({ role }) => role !== "orchestrator"));

    const narrowed = await fixture.qualify({ workspaces: ["owner/project"], roles: ["worker"] });
    assert.deepEqual(
        narrowed.keys().toArray(),
        ["filesystem", "commands", "code-graph", "cocoindex-code"].map((server) => `${server} for worker in owner/project`)
    );
    await assert.rejects(fixture.qualify({ workspaces: ["owner/disabled"] }), /No such enabled workspace: owner\/disabled\./u);
    await assert.rejects(fixture.qualify({ roles: ["orchestrator"] }), /No such role with a local code tool: orchestrator\./u);
});

for (const { failing, says } of [
    { failing: 2, says: /^Asked a second time: /u },
    // The third to sixth calls are made together, and one bad answer is enough.
    { failing: 5, says: /^Asked four times at once: /u }
]) {
    test(`a tool whose call ${String(failing)} fails has not passed`, async (t) => {
        using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-tool-repeat-"));
        const fixture = toolFixture(directory.path);
        let calls = 0;
        const gateway = await startLocalGatewayFixture(fixture.codexHome, PROBED_TOOLS, (call) => {
            if (call.server !== "commands") return json(healthyAnswer(call));
            calls += 1;
            return json(calls === failing ? { status: "failed" } : healthyAnswer(call));
        });
        t.after(() => gateway.close());
        const verdict = (await fixture.qualify({ roles: ["worker"] })).get("commands for worker in owner/project");
        assert.equal(verdict?.status, "failed");
        assert.match(verdict?.detail ?? "", says);
    });
}
