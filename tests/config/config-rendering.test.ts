import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";
import { readRuleSyncSubagent, readRuleSyncSubagents, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    compose,
    composeUserConfigDriftMessage,
    composeUserConfigToFile,
    isBridgeMcpCatalogueCurrent,
    loadPortable,
    renderBridgeMcpCatalogue,
    serializeToml,
    type TomlTable,
    validateProviderContracts,
    writeBridgeMcpCatalogueToFile
} from "@simulatorlife/autodev-runtime/config";
import { userLevelSkills } from "@simulatorlife/autodev-runtime/platform/user-level-skills";
import { listBundledPlugins } from "@simulatorlife/autodev-runtime/shared/bundled-plugins";
import { parse } from "smol-toml";

import { createCodexMcpSource } from "../../runtime/src/platform/codex-mcp-source.ts";

test("TOML serialization is parseable and ends with one newline", () => {
    const input: TomlTable = { z: "last", a: true, nested: { value: 2 } };
    const output = serializeToml(input);
    assert.equal(output.endsWith("\n"), true);
    assert.equal(output.endsWith("\n\n"), false);
    // smol-toml returns null-prototype objects; structuredClone restores normal prototypes.
    const parsed = structuredClone(parse(output));
    assert.deepEqual(parsed, input);
});

test("composition preserves local state while AutoDev-owned keys win", () => {
    const result = compose(
        {
            owner: "autodev",
            hooks: { generated: true },
            mcp_servers: { lsp: { command: "lsp" } },
            plugins: { "codex-app-tools@openai-bundled": { enabled: false } }
        },
        {
            owner: "local",
            hooks: { state: { disabled: true }, stale: true },
            notify: "desktop",
            mcp_servers: { custom: { command: "custom" } },
            plugins: {
                "codex-app-tools@openai-bundled": { enabled: true },
                "github@openai-curated": { enabled: true }
            }
        }
    );
    assert.equal(result.owner, "autodev");
    assert.deepEqual(result.hooks, { state: { disabled: true } });
    assert.deepEqual(result.mcp_servers, {
        lsp: { command: "lsp" },
        custom: { command: "custom" }
    });
    assert.deepEqual(result.plugins, {
        "codex-app-tools@openai-bundled": { enabled: false },
        "github@openai-curated": { enabled: true }
    });
    assert.equal(result.notify, "desktop");
});

test("composition disables every bundled OpenAI plugin the portable source does not enable", () => {
    // The bundled marketplace ships native Codex surfaces (browser control,
    // computer use, the CUA REPL) that AutoDev does not expose to agents. The
    // portable source names the bundled plugins it allows; every other bundled
    // plugin is off even when the local config turns it on, so a plugin OpenAI
    // ships later cannot re-expose its tools.
    const result = compose(
        {
            plugins: {
                "codex-app-tools@openai-bundled": { enabled: true },
                "browser@openai-bundled": { enabled: false }
            }
        },
        {
            plugins: {
                "codex-app-tools@openai-bundled": { enabled: false },
                "unified-computer-use@openai-bundled": {
                    enabled: true,
                    mcp_servers: { cua_repl: { enabled: true } }
                },
                "github@openai-curated": { enabled: true }
            }
        }
    );
    assert.deepEqual(result.plugins, {
        "codex-app-tools@openai-bundled": { enabled: true },
        "browser@openai-bundled": { enabled: false },
        "unified-computer-use@openai-bundled": {
            enabled: false,
            mcp_servers: { cua_repl: { enabled: true } }
        },
        "github@openai-curated": { enabled: true }
    });
});

test("composition names every installed bundled plugin the portable source does not allow", () => {
    // Codex enables an installed plugin unless the config names it as disabled,
    // so a bundled plugin it installs after the last install is live for every
    // agent until a compose names it.
    const result = compose(
        {
            plugins: { "codex-app-tools@openai-bundled": { enabled: true } }
        },
        { plugins: {} },
        {
            bundledPlugins: ["browser", "codex-app-tools", "unified-computer-use"]
        }
    );
    assert.deepEqual(result.plugins, {
        "codex-app-tools@openai-bundled": { enabled: true },
        "browser@openai-bundled": { enabled: false },
        "unified-computer-use@openai-bundled": { enabled: false }
    });
});

test("the bundled lockdown holds even when the portable source declares no plugins", () => {
    const result = compose({}, { plugins: { "browser@openai-bundled": { enabled: true } } }, { bundledPlugins: ["unified-computer-use"] });
    assert.deepEqual(result.plugins, {
        "browser@openai-bundled": { enabled: false },
        "unified-computer-use@openai-bundled": { enabled: false }
    });
});

test("the composed config disables a bundled plugin Codex has installed", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "autodev-bundled-compose-"));
    try {
        mkdirSync(join(codexHome, "plugins", "cache", "openai-bundled", "browser", "1.0"), { recursive: true });
        const result = compose(
            { plugins: { "codex-app-tools@openai-bundled": { enabled: true } } },
            {},
            { bundledPlugins: listBundledPlugins(codexHome) }
        );
        assert.deepEqual(result.plugins, {
            "codex-app-tools@openai-bundled": { enabled: true },
            "browser@openai-bundled": { enabled: false }
        });
    } finally {
        await rm(codexHome, { recursive: true, force: true });
    }
});

test("a changed setting is reported by name, without its value", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autodev-compose-drift-"));
    const output = join(directory, "config.toml");
    const mcp = createCodexMcpSource(process.cwd());
    const run = (isCheckOnly: boolean) =>
        composeUserConfigToFile("config/config.autodev.toml", mcp.source, join(SUBAGENTS_SOURCE, "orchestrator.md"), output, output, isCheckOnly);
    try {
        run(false);
        assert.equal(run(true).status, "matches");
        const installed = readFileSync(output, "utf8");
        const changed = installed.replace(/^model_reasoning_effort = .*$/mu, 'model_reasoning_effort = "an-operator-value"');
        assert.notEqual(changed, installed);
        await writeFile(output, changed);
        const drift = run(true);
        assert.ok(drift.status === "drift");
        assert.deepEqual(drift.settings, ["model_reasoning_effort"]);
        assert.match(composeUserConfigDriftMessage(drift), /differs from the composed config in model_reasoning_effort$/u);

        await writeFile(output, installed + "\n# a note\n");
        const reformatted = run(true);
        assert.ok(reformatted.status === "drift");
        assert.match(composeUserConfigDriftMessage(reformatted), /only in formatting$/u);
    } finally {
        await rm(mcp.root, { recursive: true, force: true });
        await rm(directory, { recursive: true, force: true });
    }
});

test("composition drops legacy permission and sandbox keys outside the portable source", () => {
    const result = compose(
        {
            default_permissions: ":danger-full-access",
            approval_policy: "never",
            approvals_reviewer: "user"
        },
        {
            sandbox_mode: "workspace-write",
            sandbox_workspace_write: { network_access: true },
            default_permissions: "rulesync",
            permissions: {
                rulesync: {
                    extends: ":workspace",
                    filesystem: { ":minimal": "read" }
                }
            },
            notify: "desktop"
        }
    );
    assert.equal(result.default_permissions, ":danger-full-access");
    assert.equal(result.approval_policy, "never");
    assert.equal(Object.hasOwn(result, "permissions"), false);
    assert.equal(Object.hasOwn(result, "sandbox_mode"), false);
    assert.equal(Object.hasOwn(result, "sandbox_workspace_write"), false);
    assert.equal(result.notify, "desktop");
});

test("composition retires the Router's Codex routing and keeps the operator's own model choices", () => {
    const routed = compose(
        { model_verbosity: "low", agents: { enabled: false } },
        {
            model: "autodev/orchestrator",
            model_provider: "local_model_router",
            openai_base_url: "http://127.0.0.1:4100/v1",
            model_catalog_json: "./codex-model-catalog.json",
            model_providers: {
                local_model_router: { base_url: "http://127.0.0.1:4100/v1" },
                azure: { base_url: "https://example.invalid/openai" }
            },
            agents: {
                max_depth: 1,
                worker: { config_file: "./agents/worker.toml" }
            },
            notify: "desktop"
        }
    );
    assert.deepEqual(routed, {
        model_verbosity: "low",
        agents: { enabled: false },
        model_providers: { azure: { base_url: "https://example.invalid/openai" } },
        notify: "desktop"
    });

    const chosen = compose(
        {},
        {
            model: "gpt-6-luna",
            model_provider: "azure",
            model_providers: {
                local_model_router: { base_url: "http://127.0.0.1:4100/v1" }
            }
        }
    );
    assert.deepEqual(chosen, { model: "gpt-6-luna", model_provider: "azure" });
});

test("the root config enables exactly the servers the orchestrator subagent grants", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autodev-root-role-"));
    try {
        const portable = join(directory, "portable.toml");
        const mcp = join(directory, "mcp.toml");
        const role = join(directory, "orchestrator.md");
        await writeFile(portable, 'owner = "autodev"\n');
        await writeFile(
            mcp,
            [
                "[mcp_servers.lsp]",
                'command = "bash"',
                'args = ["-lc", "lsp"]',
                "[mcp_servers.code-graph]",
                'command = "bash"',
                'args = ["-lc", "graph"]',
                'default_tools_approval_mode = "prompt"',
                "[mcp_servers.playwright]",
                'command = "bash"',
                'args = ["-lc", "pw"]',
                ""
            ].join("\n")
        );
        await writeFile(
            role,
            [
                "---",
                "name: orchestrator",
                "description: Root orchestrator.",
                "targets: []",
                "autodev:",
                "  kind: orchestrator",
                "  mcp:",
                "    lsp: {}",
                "    code-graph:",
                "      approval: approve",
                "      tools: [graph_status, find_symbols]",
                "    codex_app:",
                "      tools: [request_user_input]",
                "---",
                "",
                "You are the root orchestrator.",
                ""
            ].join("\n")
        );
        const result = compose(loadPortable(portable, mcp, role), {
            mcp_servers: {
                "code-graph": { command: "stale" },
                custom: { command: "custom" }
            }
        });
        assert.deepEqual(result.mcp_servers, {
            lsp: { command: "bash", args: ["-lc", "lsp"], enabled: true },
            "code-graph": {
                command: "bash",
                args: ["-lc", "graph"],
                default_tools_approval_mode: "approve",
                enabled: true,
                enabled_tools: ["graph_status", "find_symbols"]
            },
            playwright: { command: "bash", args: ["-lc", "pw"], enabled: false },
            custom: { command: "custom" }
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("the portable Codex configuration disables Codex-native sub-agents on root threads", () => {
    // `features.multi_agent = false` alone still leaves Codex's `collaboration`
    // namespace (`spawn_agent`, ...) and its multi-agent role and mode
    // instructions on Desktop root threads; only `[agents]` removes them, so
    // delegation runs through the xacpx MCP alone.
    const portable = parse(readFileSync(join(import.meta.dirname, "../../config/config.autodev.toml"), "utf8")) as TomlTable;
    assert.deepEqual({ ...(portable.agents as TomlTable) }, { enabled: false });
    assert.equal((portable.features as TomlTable).multi_agent_v2, false);
});

test("no role subagent grants a separate spawn MCP server", () => {
    const roles = readRuleSyncSubagents(join(import.meta.dirname, "../..", SUBAGENTS_SOURCE));
    for (const role of roles) {
        assert.equal(role.mcp.autodev_spawn, undefined, `${role.name} must not grant a separate spawn MCP server`);
    }
});

test("the portable Codex configuration exports its telemetry to OpenLIT without storing secrets", () => {
    // The router no longer receives OTLP: the agents export straight to the
    // authenticated first-party receiver, so the portable configuration is
    // where that decision is made.
    const portablePath = join(import.meta.dirname, "../../config/config.autodev.toml");
    const source = readFileSync(portablePath, "utf8");
    const otel = (parse(source) as TomlTable).otel as TomlTable;
    assert.equal(((otel.exporter as TomlTable)["otlp-http"] as TomlTable).endpoint, "http://127.0.0.1:4318/v1/logs");
    assert.equal(((otel.trace_exporter as TomlTable)["otlp-http"] as TomlTable).endpoint, "http://127.0.0.1:4318/v1/traces");
    assert.equal(((otel.metrics_exporter as TomlTable)["otlp-http"] as TomlTable).endpoint, "http://127.0.0.1:4318/v1/metrics");
    // The receiver is authenticated with a bearer token, and the token lives in
    // the out-of-repository secret file -- never in the configuration. The
    // provider `env_key` names are not secrets: they name variables the agent
    // reads from its own environment.
    assert.doesNotMatch(source, /Bearer|OTLP_API_KEY/u);
});

test("bridge MCP catalogues are deterministic and preserve launch authentication", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autodev-mcp-"));
    const savedKey = process.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY;
    process.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY = "do-not-leak-credential";
    try {
        const source = join(directory, "mcp.toml");
        await writeFile(
            source,
            '[mcp_servers.zed]\ncommand = "z"\n\n[mcp_servers.alpha]\ncommand = "a"\nargs = ["--stdio"]\ncwd = "/plugin"\n\n[mcp_servers.context7]\nurl = "https://example.invalid/mcp"\nbearer_token_env_var = "CONTEXT7_API_KEY"\nhttp_headers = { "X-Test" = "placeholder" }\n\n[mcp_servers.googleDeveloperKnowledge]\nurl = "https://developerknowledge.googleapis.com/mcp"\nenv_http_headers = { "X-Goog-Api-Key" = "GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY" }\n'
        );
        const rendered = renderBridgeMcpCatalogue(source);
        assert.equal(
            rendered,
            '{\n  "alpha": {\n    "command": "a",\n    "args": [\n      "--stdio"\n    ],\n    "cwd": "/plugin"\n  },\n  "context7": {\n    "url": "https://example.invalid/mcp",\n    "bearer_token_env_var": "CONTEXT7_API_KEY",\n    "http_headers": {\n      "X-Test": "placeholder"\n    }\n  },\n  "googleDeveloperKnowledge": {\n    "url": "https://developerknowledge.googleapis.com/mcp",\n    "http_headers": {\n      "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"\n    }\n  },\n  "zed": {\n    "command": "z"\n  }\n}\n'
        );
        assert.equal(rendered.includes("do-not-leak-credential"), false);
    } finally {
        if (savedKey === undefined) delete process.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY;
        else process.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY = savedKey;
        await rm(directory, { recursive: true, force: true });
    }
});

test("the gateway catalogue keeps the remote backends the clients never name", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autodev-mcp-gateway-backends-"));
    try {
        const source = join(directory, "mcp.jsonc");
        await writeFile(
            source,
            [
                "{",
                '  "mcpServers": {',
                '    "filesystem": { "command": "bash", "args": ["-lc", "adapter filesystem"] },',
                '    "context7": { "command": "bash", "args": ["-lc", "adapter context7"] }',
                "  },",
                '  "gatewayBackends": {',
                '    "context7": { "url": "https://mcp.context7.com/mcp", "bearer_token_env_var": "CONTEXT7_API_KEY" }',
                "  }",
                "}"
            ].join("\n")
        );
        const catalogue = JSON.parse(renderBridgeMcpCatalogue(source)) as Record<string, Record<string, unknown>>;
        // The catalogue is the gateway's own view: the remote backend and its
        // credential reference, never the client's adapter.
        assert.deepEqual(catalogue.context7, {
            url: "https://mcp.context7.com/mcp",
            bearer_token_env_var: "CONTEXT7_API_KEY"
        });
        assert.deepEqual(catalogue.filesystem, { command: "bash", args: ["-lc", "adapter filesystem"] });

        // A registration that names a backend would reach it directly.
        const bypassing = join(directory, "bypass.jsonc");
        await writeFile(bypassing, '{ "mcpServers": { "context7": { "url": "https://mcp.context7.com/mcp" } } }');
        assert.throws(() => renderBridgeMcpCatalogue(bypassing), /declares a backend URL for context7/u);

        // A backend for a server nobody registers is unreachable configuration.
        const orphaned = join(directory, "orphan.jsonc");
        await writeFile(orphaned, '{ "mcpServers": {}, "gatewayBackends": { "context7": { "url": "https://mcp.context7.com/mcp" } } }');
        assert.throws(() => renderBridgeMcpCatalogue(orphaned), /declares no mcpServers/u);

        const unregistered = join(directory, "unregistered.jsonc");
        await writeFile(
            unregistered,
            '{ "mcpServers": { "filesystem": { "command": "bash" } }, "gatewayBackends": { "context7": { "url": "https://mcp.context7.com/mcp" } } }'
        );
        assert.throws(() => renderBridgeMcpCatalogue(unregistered), /unregistered server: context7/u);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("bridge MCP catalogue applies wholesale codexcli overrides, keeps disabled registrations, drops null exclusions, and fails closed on invalid overrides", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autodev-mcp-codex-overrides-"));
    try {
        const source = join(directory, "mcp.jsonc");
        await writeFile(
            source,
            JSON.stringify({
                mcpServers: {
                    replaced: { command: "node", args: ["old.js"], cwd: "/old" },
                    excluded: { command: "node", args: ["drop.js"] },
                    "disabled-stdio": { command: "bash", args: ["-lc", "adapter off"], disabled: true },
                    context7: { command: "bash", args: ["-lc", "adapter context7"], disabled: true }
                },
                gatewayBackends: {
                    context7: {
                        url: "https://mcp.context7.com/mcp",
                        headers: { "X-Static": "${STATIC_VAR}" },
                        env_http_headers: { "X-Api-Key": "CONTEXT7_API_KEY" }
                    }
                },
                codexcli: {
                    mcpServers: {
                        replaced: { command: "python3", args: ["new.py"] },
                        excluded: null,
                        "codex-only": { command: "node", args: ["codex.js"] }
                    }
                }
            })
        );

        const catalogue = JSON.parse(renderBridgeMcpCatalogue(source)) as Record<string, Record<string, unknown>>;
        assert.deepEqual(catalogue, {
            "codex-only": { command: "node", args: ["codex.js"] },
            context7: {
                url: "https://mcp.context7.com/mcp",
                http_headers: {
                    "X-Static": "${STATIC_VAR}",
                    "X-Api-Key": "${CONTEXT7_API_KEY}"
                }
            },
            "disabled-stdio": { command: "bash", args: ["-lc", "adapter off"] },
            // Wholesale replacement: shared `cwd: "/old"` is NOT merged into the override.
            replaced: { command: "python3", args: ["new.py"] }
        });

        const output = join(directory, "mcp-servers.json");
        writeBridgeMcpCatalogueToFile(source, output);
        assert.equal(isBridgeMcpCatalogueCurrent(source, output), true);

        // Malformed codexcli target map and invalid override entries fail closed instead of being silently skipped.
        const badTargetMap = join(directory, "bad-target-map.jsonc");
        await writeFile(badTargetMap, JSON.stringify({ mcpServers: { fs: { command: "node" } }, codexcli: { mcpServers: "bad" } }));
        assert.throws(() => renderBridgeMcpCatalogue(badTargetMap), /codexcli\.mcpServers/u);

        const badOverride = join(directory, "bad-override.jsonc");
        await writeFile(badOverride, JSON.stringify({ mcpServers: { fs: { command: "node" } }, codexcli: { mcpServers: { fs: 42 } } }));
        assert.throws(() => renderBridgeMcpCatalogue(badOverride), /codexcli\.mcpServers\.fs/u);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("canonical repository bridge MCP catalogue agrees with the shared Data codexcli target inventory", () => {
    const repositoryRoot = join(import.meta.dirname, "../..");
    const repository = new RuleSyncRepository(repositoryRoot);
    const codexInventory = repository.loadMcpTargetInventory("codexcli");
    assert.equal(codexInventory.valid, true);

    const catalogue = JSON.parse(renderBridgeMcpCatalogue(join(repositoryRoot, ".rulesync", "mcp.jsonc"))) as Record<string, unknown>;
    assert.deepEqual(Object.keys(catalogue).sort(compareStrings), codexInventory.servers.map((entry) => entry.name).sort(compareStrings));
});

test("execution-contract provider delegation is explicit and rejects legacy fields", () => {
    assert.deepEqual(
        validateProviderContracts({
            codex: {
                delegation: "xacpx",
                permissionMode: "native",
                mcpIngress: "local"
            },
            claude: {
                delegation: "xacpx",
                permissionMode: "native",
                mcpIngress: "local"
            },
            "opencli-chatgpt": {
                delegation: "xacpx",
                permissionMode: "upstream",
                mcpIngress: "gateway"
            }
        }),
        {
            codex: {
                delegation: "xacpx",
                permissionMode: "native",
                mcpIngress: "local"
            },
            claude: {
                delegation: "xacpx",
                permissionMode: "native",
                mcpIngress: "local"
            },
            "opencli-chatgpt": {
                delegation: "xacpx",
                permissionMode: "upstream",
                mcpIngress: "gateway"
            }
        }
    );
    assert.throws(
        () =>
            validateProviderContracts({
                "opencli-chatgpt": {
                    delegation: "xacpx",
                    permissionMode: "upstream",
                    mcpIngress: "none"
                }
            }),
        /cannot declare delegation 'xacpx' with mcpIngress 'none'/u
    );
    assert.throws(() => validateProviderContracts({ unknown: {} }), /must declare delegation/);
    assert.throws(
        () =>
            validateProviderContracts({
                codex: { delegation: "codex" }
            }),
        /must declare delegation/
    );
    assert.throws(
        () =>
            validateProviderContracts({
                minimax: {
                    delegation: "xacpx",
                    mcpIngress: "local",
                    spawnTools: ["invoke_subagent"]
                }
            }),
        /must not declare legacy spawnTools/
    );
    assert.throws(
        () =>
            validateProviderContracts({
                antigravity: {
                    delegation: "xacpx",
                    mcpIngress: "local",
                    roleMcpInjection: true
                }
            }),
        /must not declare legacy roleMcpInjection/
    );
});

/**
The Commands tools the canonical orchestrator role source enables.
*/
function orchestratorRoleCommands(): string[] {
    const tools = readRuleSyncSubagent(SUBAGENTS_SOURCE, "orchestrator").mcp.commands?.tools;
    assert.ok(
        Array.isArray(tools) && tools.every((tool) => typeof tool === "string"),
        "the orchestrator role must enable an explicit Commands tool list"
    );
    return tools;
}

test("orchestrator MCP contract is provider-agnostic and omits Codex-only plugin MCPs", () => {
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as {
        roles: Record<
            string,
            {
                mcp?: string[];
                mcpTools?: Record<string, string[]>;
                allowProviderHop?: boolean;
            }
        >;
    };
    const orchestrator = contract.roles.orchestrator;
    assert.ok(orchestrator, "orchestrator role must be declared");
    assert.deepEqual(
        orchestrator.mcp,
        ["filesystem", "lsp", "cocoindex-code", "code-graph", "xacpx", "autodev", "commands", "delivery"],
        "orchestrator MCPs must be provider-agnostic and include xacpx in deterministic order"
    );
    assert.equal("allowProviderHop" in orchestrator, false);
    assert.deepEqual(orchestrator.mcpTools, {
        "code-graph": ["graph_status", "find_symbols", "find_callers", "find_callees", "file_dependencies"],
        autodev: ["list-model-providers", "update-provider-routing", "update-provider-limits"],
        // The Commands grant is the role source's own list, in its order; the
        // contract must carry it unchanged rather than a copy maintained here.
        commands: orchestratorRoleCommands(),
        delivery: ["get_delivery", "get_pull_request", "open_pull_request", "answer_review_thread", "merge_pull_request"]
    });

    for (const [roleName, roleConfig] of Object.entries(contract.roles)) {
        assert.ok(!(roleConfig.mcp ?? []).includes("codex_app"), `${roleName} must not list Codex-only codex_app in canonical mcp`);
        assert.ok(!(roleConfig.mcpTools ?? {}).codex_app, `${roleName} must not list codex_app in canonical mcpTools`);
    }
});

test("context7 is enabled on docs-researcher and explorer only", () => {
    // Freeze the per-role context7 boundary. docs-researcher and explorer are
    // the only roles the orchestrator enables Context7 on; every other role
    // (including the root orchestrator itself and browser-tester) must not
    // list context7 in its mcp set. This test reads the live contract so a
    // render failure surfaces here before it reaches install --check.
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as { roles: Record<string, { mcp?: string[] }> };

    const enabledRoles = ["docs-researcher", "explorer"];
    for (const roleName of enabledRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("context7"), `${roleName} must enable context7`);
    }

    const disabledRoles = ["browser-tester", "default", "orchestrator", "smart", "validator", "worker"];
    for (const roleName of disabledRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok(!(roleConfig.mcp ?? []).includes("context7"), `${roleName} must not enable context7`);
    }

    // Per-role MCP ordering must respect MCP_ORDER (filesystem=0, lsp=1,
    // cocoindex-code=2, code-graph=3, playwright=4, openaiDeveloperDocs=5,
    // context7=6, googleDeveloperKnowledge=7, codex_app=8): within each role's
    // mcp list, known servers appear in ascending MCP_ORDER index; unknown keys
    // sort lexicographically after them. This protects against accidental
    // reorderings.
    const ORDER: Record<string, number> = {
        filesystem: 0,
        lsp: 1,
        "cocoindex-code": 2,
        "code-graph": 3,
        playwright: 4,
        openaiDeveloperDocs: 5,
        context7: 6,
        googleDeveloperKnowledge: 7,
        exa: 8,
        codex_app: 9,
        github: 10,
        xacpx: 11
    };
    for (const [roleName, roleConfig] of Object.entries(contract.roles)) {
        const mcp = roleConfig.mcp ?? [];
        let last = -1;
        for (const name of mcp) {
            const index = ORDER[name] ?? 99;
            assert.ok(index >= last, `${roleName} mcp ordering violated: ${name} (${index}) after ${last}`);
            last = index;
        }
    }
});

test("googleDeveloperKnowledge is enabled on the documentation roles only", () => {
    // Freeze the per-role googleDeveloperKnowledge boundary. docs-researcher and
    // smart are the only roles that enable Google Developer Knowledge; every
    // other role (including the root orchestrator, browser-tester, explorer,
    // implementation roles, and playtest roles) must not list it in its mcp set.
    // This test reads the live contract so a render failure surfaces here before
    // it reaches install --check.
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as { roles: Record<string, { mcp?: string[] }> };

    const enabledRoles = new Set(["docs-researcher", "smart"]);
    for (const roleName of enabledRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("googleDeveloperKnowledge"), `${roleName} must enable googleDeveloperKnowledge`);
    }

    for (const [roleName, roleConfig] of Object.entries(contract.roles)) {
        if (enabledRoles.has(roleName)) continue;
        assert.ok(!(roleConfig.mcp ?? []).includes("googleDeveloperKnowledge"), `${roleName} must not enable googleDeveloperKnowledge`);
    }
});

test("exa is enabled on the documentation roles only and native web_search is disabled", () => {
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as {
        roles: Record<string, { mcp?: string[]; webResearch?: unknown }>;
    };

    const enabledRoles = new Set(["docs-researcher", "smart"]);
    for (const roleName of enabledRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("exa"), `${roleName} must enable exa`);
    }

    for (const [roleName, roleConfig] of Object.entries(contract.roles)) {
        assert.equal(roleConfig.webResearch, undefined, `${roleName} must not enable native webResearch`);
        if (enabledRoles.has(roleName)) continue;
        assert.ok(!(roleConfig.mcp ?? []).includes("exa"), `${roleName} must not enable exa`);
    }
});

test("code-graph is enabled on code-capable roles with its five-tool allowlist and disabled on non-code roles", () => {
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as {
        roles: Record<string, { mcp?: string[]; mcpTools?: Record<string, string[]> }>;
    };
    const expectedTools = ["graph_status", "find_symbols", "find_callers", "find_callees", "file_dependencies"];
    const codeRoles = ["default", "explorer", "smart", "validator", "worker", "orchestrator"];
    for (const roleName of codeRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("code-graph"), `${roleName} must enable code-graph`);
        assert.deepEqual(roleConfig.mcpTools?.["code-graph"], expectedTools, `${roleName} must have exactly the five code-graph tools`);
    }

    const nonCodeRoles = ["docs-researcher", "browser-tester"];
    for (const roleName of nonCodeRoles) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok(!(roleConfig.mcp ?? []).includes("code-graph"), `${roleName} must not enable code-graph`);
        assert.ok(!(roleConfig.mcpTools ?? {})["code-graph"], `${roleName} must not list code-graph in mcpTools`);
    }
});

test("lsp is scoped to precision tools on normal implementation roles and unrestricted on specialist roles", () => {
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as {
        roles: Record<string, { mcp?: string[]; mcpTools?: Record<string, string[]> }>;
    };
    const expectedTools = [
        "lsp_find_symbol",
        "lsp_smart_search",
        "lsp_goto_definition",
        "lsp_goto_type_definition",
        "lsp_find_references",
        "lsp_find_implementations",
        "lsp_type_hierarchy",
        "lsp_hover",
        "lsp_signature_help",
        "lsp_document_symbols",
        "lsp_diagnostics",
        "lsp_index_files",
        "lsp_workspace_diagnostics",
        "lsp_rename",
        "lsp_code_actions",
        "lsp_format_document"
    ];
    // CCC owns discovery and code-graph owns call/import relationships; normal
    // implementation roles must not see the LSP tools that compete with them.
    const demotedTools = ["lsp_workspace_symbols", "lsp_call_hierarchy", "lsp_file_imports", "lsp_related_files"];
    for (const roleName of ["default", "worker"]) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("lsp"), `${roleName} must enable lsp`);
        assert.deepEqual(roleConfig.mcpTools?.lsp, expectedTools, `${roleName} must have exactly the scoped lsp precision tools`);
        for (const tool of demotedTools) assert.ok(!roleConfig.mcpTools?.lsp?.includes(tool), `${roleName} must not expose ${tool}`);
    }

    // Discovery, validation, and deep-debug roles keep the full LSP surface as
    // the escape hatch for questions the preferred owners cannot answer.
    for (const roleName of ["explorer", "validator", "smart", "orchestrator"]) {
        const roleConfig = contract.roles[roleName];
        assert.ok(roleConfig, `${roleName} role must be declared`);
        assert.ok((roleConfig.mcp ?? []).includes("lsp"), `${roleName} must enable lsp`);
        assert.ok(!(roleConfig.mcpTools ?? {}).lsp, `${roleName} must keep the unrestricted lsp surface`);
    }
});

test("Playtester and Browser Tester project role tool/env/shell boundaries without legacy provider exclusions", () => {
    const contract = JSON.parse(readFileSync("config/execution-contract.json", "utf8")) as {
        roles: Record<
            string,
            {
                shell?: boolean;
                hooks?: boolean;
                roleScopedMcp?: string[];
                mcpEnvVars?: Record<string, string[]>;
                mcpTools?: Record<string, string[]>;
            }
        >;
        providers: Record<
            string,
            {
                delegation?: string;
                mcpIngress?: string;
                roleMcpInjection?: boolean;
                spawnTools?: string[];
            }
        >;
    };
    assert.equal(contract.roles["browser-tester"]?.mcpTools?.playwright?.includes("browser_evaluate"), true);
    assert.equal(contract.roles.smart?.mcpTools?.playwright?.includes("browser_evaluate"), true);
    assert.equal(contract.roles["browser-tester"]?.shell, false);
    assert.equal(contract.roles["browser-tester"]?.hooks, false);
    assert.equal(contract.roles.playtester?.shell, false);
    assert.equal(contract.roles.playtester?.hooks, false);
    assert.equal("roleScopedMcp" in (contract.roles["browser-tester"] ?? {}), false);
    assert.equal("roleScopedMcp" in (contract.roles.playtester ?? {}), false);
    assert.deepEqual(contract.roles["browser-tester"]?.mcpEnvVars?.playwright, [
        "PATH",
        "HOME",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "LC_ALL",
        "CODEX_HOME",
        "AUTODEV_REPO_ROOT",
        "AUTODEV_NODE_BIN",
        "PLAYWRIGHT_BROWSERS_PATH"
    ]);
    assert.equal(
        contract.roles.playtester?.mcpEnvVars?.playtest?.includes("AUTODEV_PLAYTEST_CONTROL_API_TOKEN"),
        false,
        "the MCP reads the runner token from the protected secret file"
    );
    for (const [providerName, provider] of Object.entries(contract.providers)) {
        assert.equal("roleMcpInjection" in provider, false, `${providerName} must not carry legacy roleMcpInjection`);
        assert.equal("spawnTools" in provider, false, `${providerName} must not carry legacy spawnTools`);
    }
    for (const provider of ["claude", "codex", "copilot", "mcode", "minimax", "opencli-chatgpt", "antigravity-gemini", "antigravity-claude-gpt"]) {
        assert.equal(contract.providers[provider]?.delegation, "xacpx");
    }
    assert.equal(contract.providers["opencli-gemini"]?.delegation, "none");
    assert.equal(contract.providers["opencli-gemini"]?.mcpIngress, "site-native");
});

test("every AutoDev user-level skill is explicitly gated on the root config", () => {
    const userSkills = userLevelSkills(join(import.meta.dirname, "../../.rulesync/skills"));
    const checkSurface = (tomlPath: string) => {
        const parsed = parse(readFileSync(tomlPath, "utf8")) as {
            skills?: { config?: Array<{ name?: unknown; enabled?: unknown }> };
        };
        const entries = parsed.skills?.config ?? [];
        const seen = new Map<string, boolean>();
        for (const entry of entries) {
            assert.equal(typeof entry.name, "string", `${tomlPath}: skill name`);
            assert.equal(typeof entry.enabled, "boolean", `${tomlPath}: skill enabled flag for ${String(entry.name)}`);
            const name = entry.name as string;
            assert.equal(seen.has(name), false, `${tomlPath}: duplicate [[skills.config]] entry for ${name}`);
            seen.set(name, entry.enabled as boolean);
        }
        for (const skill of userSkills) {
            assert.equal(seen.has(skill), true, `${tomlPath}: missing explicit enabled/disabled gate for user-level skill ${skill}`);
        }
    };

    checkSurface(join(import.meta.dirname, "../../config/config.autodev.toml"));
});
