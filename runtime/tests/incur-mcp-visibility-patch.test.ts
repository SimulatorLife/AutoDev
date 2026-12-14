import assert from "node:assert/strict";
import test from "node:test";

import { Cli, Mcp, Openapi, z } from "incur";

type ListedTool = {
    readonly name: string;
    readonly annotations?: Record<string, unknown>;
    readonly _meta?: {
        readonly instructions?: string;
        readonly ui?: {
            readonly resourceUri?: string;
            readonly visibility?: readonly string[];
        };
    };
};

async function listToolsViaHttpMcp(cli: Cli.Cli): Promise<readonly ListedTool[]> {
    const response = await cli.fetch(
        new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json"
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
                params: {}
            })
        })
    );
    assert.equal(response.status, 200);
    const body = await response.text();
    const dataLine = body
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith("data: "));
    const payload = JSON.parse(dataLine ? dataLine.slice("data: ".length) : body) as {
        readonly result?: { readonly tools?: readonly ListedTool[] };
    };
    assert.ok(payload.result?.tools, "expected tools/list result to include tools");
    return payload.result.tools;
}

function createVisibilityFixtureCli(): Cli.Cli {
    const appVisibility: readonly Mcp.ToolVisibility[] = ["app"];
    const modelVisibility: readonly Mcp.ToolVisibility[] = ["model"];
    const combinedVisibility: readonly Mcp.ToolVisibility[] = ["model", "app"];

    return Cli.create("visibility-fixture", {
        description: "Fixture CLI for per-command MCP _meta.ui.visibility.",
        mcp: { tools: { discovery: "direct" } }
    })
        .app("goal-ui", {
            uri: "ui://test/goal-ui",
            html: "<main>ok</main>"
        })
        .command("claim-probe", {
            description: "App-only bridge command.",
            options: z.object({ token: z.string() }),
            output: z.object({ claimed: z.string() }),
            mcp: {
                name: "claim_probe",
                visibility: appVisibility
            },
            run: ({ options }) => ({ claimed: options.token })
        })
        .command("probe-status", {
            description: "Model-only status command.",
            output: z.object({ ready: z.boolean() }),
            mcp: {
                name: "probe_status",
                annotations: { readOnlyHint: true },
                visibility: modelVisibility
            },
            run: () => ({ ready: true })
        })
        .command("continue-goal", {
            description: "Combined app resourceUri, visibility, and instructions command.",
            output: z.object({ ok: z.boolean() }),
            mcp: {
                name: "continue_goal",
                app: "goal-ui",
                instructions: "Confirm via widget.",
                visibility: combinedVisibility
            },
            run: () => ({ ok: true })
        })
        .command("plain-status", {
            description: "Command without MCP UI metadata.",
            output: z.object({ ok: z.boolean() }),
            mcp: {
                name: "plain_status"
            },
            run: () => ({ ok: true })
        });
}

test("per-command mcp.visibility emits _meta.ui.visibility in tools/list while preserving CLI and OpenAPI", async () => {
    const cli = createVisibilityFixtureCli();

    const tools = await listToolsViaHttpMcp(cli);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    assert.deepEqual(byName.get("claim_probe")?._meta, {
        ui: { visibility: ["app"] }
    });
    assert.deepEqual(byName.get("probe_status")?._meta, {
        ui: { visibility: ["model"] }
    });
    assert.equal(byName.get("probe_status")?.annotations?.readOnlyHint, true);
    assert.deepEqual(byName.get("continue_goal")?._meta, {
        instructions: "Confirm via widget.",
        ui: {
            resourceUri: "ui://test/goal-ui",
            visibility: ["model", "app"]
        }
    });
    assert.equal(byName.get("plain_status")?._meta, undefined);

    // CLI execution remains intact.
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve(["claim-probe", "--token", "tok-1", "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(JSON.parse(chunks.join("")), { claimed: "tok-1" });

    // OpenAPI generation remains intact.
    const spec = Openapi.fromCli(cli);
    const paths = Object.keys(spec.paths ?? {});
    assert.ok(paths.includes("/claim-probe"), `expected /claim-probe in OpenAPI paths: ${paths.join(", ")}`);
    assert.ok(paths.includes("/probe-status"), `expected /probe-status in OpenAPI paths: ${paths.join(", ")}`);
    assert.ok(paths.includes("/continue-goal"), `expected /continue-goal in OpenAPI paths: ${paths.join(", ")}`);
    assert.ok(paths.includes("/plain-status"), `expected /plain-status in OpenAPI paths: ${paths.join(", ")}`);
});

test("invalid mcp.visibility values fail closed during MCP tool collection", () => {
    const cases: readonly { readonly label: string; readonly visibility: unknown; readonly pattern: RegExp }[] = [
        {
            label: "empty array",
            visibility: [],
            pattern: /Invalid MCP visibility on tool bad_tool: expected a non-empty array/u
        },
        {
            label: "unknown visibility target",
            visibility: ["widget"],
            pattern: /Invalid MCP visibility on tool bad_tool: 'widget' is not a valid visibility target/u
        },
        {
            label: "duplicate visibility target",
            visibility: ["app", "app"],
            pattern: /Invalid MCP visibility on tool bad_tool: duplicate visibility 'app'/u
        }
    ];

    for (const testCase of cases) {
        const commands = new Map<string, unknown>([
            [
                "bad-tool",
                {
                    description: "Invalid visibility fixture.",
                    mcp: {
                        name: "bad_tool",
                        visibility: testCase.visibility
                    },
                    run: () => ({ ok: true })
                }
            ]
        ]);
        assert.throws(() => Mcp.collectTools(commands, []), testCase.pattern, testCase.label);
    }
});
