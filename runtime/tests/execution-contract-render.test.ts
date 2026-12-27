import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isExecutionContractCurrent, renderExecutionContract, writeExecutionContractToFile } from "../src/config/render-execution-contract.ts";

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

/**
The execution contract's own tests.

The contract is the projection of the role declarations: the `autodev`
section of each role's RuleSync subagent under `.rulesync/subagents/`.
*/

interface Fixture {
    readonly subagentsDirectory: string;
    readonly contractPath: string;
    readonly rootConfigPath: string;
}

const CONTRACT_TEMPLATE = { version: 1, roles: {}, providers: {} };

/**
One role subagent: standard RuleSync frontmatter, the AutoDev section, and
the role's static prompt.
*/
function subagent(name: string, autodev: string): string {
    return `---\nname: ${name}\ndescription: The ${name} role.\ntargets: []\nautodev:\n${autodev}---\n\nYou are the ${name} role.\n`;
}

/**
The roles every contract needs: an orchestrator and the two web-research
roles, which must be granted `exa`.
*/
function roleFiles(): Record<string, string> {
    return {
        orchestrator: subagent("orchestrator", "  kind: orchestrator\n  mcp:\n    lsp: {}\n"),
        smart: subagent("smart", "  webResearch:\n    optionalMcp: [playwright]\n  mcp:\n    exa: {}\n    playwright: {}\n"),
        "docs-researcher": subagent("docs-researcher", "  readOnly: true\n  webResearch: {}\n  mcp:\n    exa: {}\n"),
        explorer: subagent(
            "explorer",
            "  readOnly: true\n  skills: [lsp-mcp-server, ccc]\n  reasoning:\n    summary: none\n  mcp:\n    code-graph:\n      approval: approve\n      tools: [find_symbols]\n      envVars: [HOME]\n    filesystem:\n      approval: approve\n"
        ),
        default: subagent("default", "  mcp: {}\n")
    };
}

function fixture(roles: Record<string, string>): Fixture {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-contract-roles-"));
    createdRoots.push(root);
    const subagentsDirectory = path.join(root, ".rulesync", "subagents");
    mkdirSync(subagentsDirectory, { recursive: true });
    for (const [role, source] of Object.entries(roles)) {
        writeFileSync(path.join(subagentsDirectory, `${role}.md`), source, "utf8");
    }
    const contractPath = path.join(root, "config", "execution-contract.json");
    mkdirSync(path.dirname(contractPath), { recursive: true });
    writeFileSync(contractPath, JSON.stringify(CONTRACT_TEMPLATE), "utf8");
    const rootConfigPath = path.join(root, "config", "config.autodev.toml");
    writeFileSync(rootConfigPath, '[mcp_servers.lsp]\ncommand = "lsp"\n', "utf8");
    return { subagentsDirectory, contractPath, rootConfigPath };
}

function render(options: Fixture): ReturnType<typeof renderExecutionContract> {
    return renderExecutionContract(options.subagentsDirectory, options.rootConfigPath, options.contractPath);
}

test("the execution contract writer and freshness check share the canonical projection", () => {
    const options = fixture(roleFiles());
    const outputPath = path.join(path.dirname(options.contractPath), "generated-contract.json");
    const input = { ...options, outputPath };

    writeExecutionContractToFile(input);
    assert.equal(isExecutionContractCurrent(input), true);

    // The tracked JSON formatter uses four spaces; installed copies may have
    // different formatting. The authorization data, not whitespace, is the contract.
    const expected = render(options);
    writeFileSync(outputPath, `${JSON.stringify(expected, null, 4)}\n`, "utf8");
    assert.equal(isExecutionContractCurrent(input), true);

    const changed = { ...expected, roles: { ...expected.roles, explorer: { ...expected.roles.explorer, readOnly: false } } };
    writeFileSync(outputPath, `${JSON.stringify(changed, null, 4)}\n`, "utf8");
    assert.equal(isExecutionContractCurrent(input), false);
    writeFileSync(outputPath, "{ malformed\n", "utf8");
    assert.equal(isExecutionContractCurrent(input), false);

    writeFileSync(outputPath, "{}\n", "utf8");
    assert.equal(isExecutionContractCurrent(input), false);
});

test("a role's kind and capability flags are projected from its subagent declaration", () => {
    const contract = render(fixture(roleFiles()));
    assert.equal(contract.roles.orchestrator?.kind, "orchestrator");
    assert.equal(contract.roles.explorer?.kind, "leaf");
    assert.equal(contract.roles.explorer?.readOnly, true);
    assert.equal(contract.roles["docs-researcher"]?.readOnly, true);
    assert.equal(contract.roles.default?.readOnly, false);
    assert.equal(contract.roles.default?.shell, true);
    assert.equal(contract.roles.default?.hooks, true);
});

test("MCP grants are flattened into the contract's per-server maps in canonical order", () => {
    const explorer = render(fixture(roleFiles())).roles.explorer;
    assert.deepEqual(explorer?.mcp, ["filesystem", "code-graph"]);
    assert.deepEqual(explorer?.mcpTools, { "code-graph": ["find_symbols"] });
    assert.deepEqual(explorer?.mcpApprovalMode, { "code-graph": "approve", filesystem: "approve" });
    assert.deepEqual(explorer?.mcpEnvVars, { "code-graph": ["HOME"] });
    assert.deepEqual(explorer?.skills, ["ccc", "lsp-mcp-server"]);
    assert.deepEqual(explorer?.reasoning, { summary: "none" });
});

test("web research is projected with the role's optional MCP servers", () => {
    const contract = render(fixture(roleFiles()));
    assert.deepEqual(contract.roles.smart?.webResearch, { search: true, fetch: true, optionalMcp: ["playwright"] });
    assert.deepEqual(contract.roles["docs-researcher"]?.webResearch, { search: true, fetch: true, optionalMcp: [] });
    assert.equal(contract.roles.explorer?.webResearch, undefined);
});

test("a web-research role without exa is refused", () => {
    const options = fixture({ ...roleFiles(), smart: subagent("smart", "  mcp:\n    lsp: {}\n") });
    assert.throws(() => render(options), /role 'smart' must enable the 'exa' MCP server/u);
});

test("the orchestrator must be declared with kind orchestrator", () => {
    const options = fixture({ ...roleFiles(), orchestrator: subagent("orchestrator", "  mcp:\n    lsp: {}\n") });
    assert.throws(() => render(options), /orchestrator declaration with kind orchestrator/u);
});

test("an orchestrator grant the root config does not declare is refused", () => {
    const options = fixture({ ...roleFiles(), orchestrator: subagent("orchestrator", "  kind: orchestrator\n  mcp:\n    github: {}\n") });
    assert.throws(() => render(options), /root config does not declare: github/u);
});

test("a role projected to a native provider subagent surface is refused", () => {
    const options = fixture({
        ...roleFiles(),
        explorer: subagent("explorer", "  readOnly: true\n").replace("targets: []", "targets: [claudecode]")
    });
    assert.throws(() => render(options), /must declare `targets: \[\]`/u);
});
