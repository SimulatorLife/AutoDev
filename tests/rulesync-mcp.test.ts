import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { parse } from "smol-toml";

type JsonObject = Record<string, unknown>;
type McpServer = JsonObject;
type RunResult = SpawnSyncReturns<string>;

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const sourceRoot = join(repositoryRoot, ".rulesync");
const mcpSource = join(sourceRoot, "mcp.jsonc");
const executionContract = join(repositoryRoot, "config/execution-contract.json");
const portableConfig = join(repositoryRoot, "config/config.autodev.toml");
const packageJson = join(repositoryRoot, "package.json");
// The CLI entry run with this test's own Node, as the installer runs rulesync
// in-process: the `.bin` shim finds `node` on PATH, and a pnpm-managed Node
// there cannot locate its store once HOME is isolated.
const rulesyncCli = join(repositoryRoot, "node_modules/rulesync/dist/cli/index.js");
const launchCommand = 'exec "${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh" ';
const userLevelFiles: Record<string, string> = {
    claudecode: ".claude.json",
    copilotcli: ".copilot/mcp-config.json",
    "antigravity-cli": ".gemini/config/mcp_config.json"
};
const urlKeys: Record<string, string> = { "antigravity-cli": "serverUrl" };
const forbiddenServers = new Set(["node_repl", "cua_repl"]);

function readJson(path: string): JsonObject {
    return JSON.parse(readFileSync(path, "utf8")) as JsonObject;
}
function source(): JsonObject {
    // The canonical declaration is JSONC: it documents the gateway's backend
    // section next to the registrations it projects.
    return parseJsoncObject(readFileSync(mcpSource, "utf8"), mcpSource);
}
function serverMap(value: unknown): Record<string, McpServer> {
    assert.ok(value && typeof value === "object" && !Array.isArray(value));
    return value as Record<string, McpServer>;
}
function declared(target: string): Record<string, McpServer> {
    const document = source();
    const servers = { ...serverMap(document.mcpServers) };
    const targetSection = document[target];
    const targetConfig =
        targetSection && typeof targetSection === "object" && !Array.isArray(targetSection)
            ? serverMap((targetSection as JsonObject).mcpServers ?? {})
            : {};
    for (const [name, override] of Object.entries(targetConfig)) {
        if (override === null) delete servers[name];
        else servers[name] = override;
    }
    return servers;
}
function runRulesync(arguments_: readonly string[], home?: string): RunResult {
    return spawnSync(process.execPath, [rulesyncCli, "generate", "--input-roots", sourceRoot, "--features", "mcp", ...arguments_, "--silent"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        timeout: 60_000,
        env: home === undefined ? process.env : { ...process.env, HOME: home }
    });
}
function generateUserLevel(home: string, ...extra: string[]): RunResult {
    return runRulesync(["--global", "--targets", Object.keys(userLevelFiles).join(","), ...extra], home);
}
function readMcpFile(path: string): Record<string, McpServer> {
    return serverMap(readJson(path).mcpServers);
}

const temporaryRoot = mkdtempSync(join(tmpdir(), "autodev-rulesync-mcp-"));
const codexRoot = join(temporaryRoot, "codex");
const home = join(temporaryRoot, "home");
mkdirSync(home, { recursive: true });
writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
        numStartups: 3,
        mcpServers: { stale: { command: "stale" } }
    })
);
const portableBefore = readFileSync(portableConfig);
for (const result of [runRulesync(["--targets", "codexcli", "--output-roots", codexRoot]), generateUserLevel(home)]) {
    assert.equal(result.status, 0, `Rulesync MCP generation failed:\n${result.stdout}\n${result.stderr}`);
}

test.after(() => rmSync(temporaryRoot, { recursive: true, force: true }));

test("Rulesync is pinned to an exact version", () => {
    const dependencies = serverMap(readJson(packageJson).devDependencies);
    assert.match(String(dependencies.rulesync), /^\d+\.\d+\.\d+$/);
});

test("portable Codex config declares no MCP servers", () => {
    const config = parse(readFileSync(portableConfig, "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(config, "mcp_servers"), false);
});

function toPlain(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(toPlain);
    if (value && typeof value === "object") {
        const plain: JsonObject = {};
        for (const [key, entry] of Object.entries(value)) plain[key] = toPlain(entry);
        return plain;
    }
    return value;
}

const ENVIRONMENT_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;

test("source declares each launch definition consistently", () => {
    const document = source();
    const shared = serverMap(document.mcpServers);
    assert.deepEqual(
        Object.keys(document).sort(compareStrings),
        ["$schema", "antigravity-cli", "claudecode", "claudedesktop", "codexcli", "copilotcli", "gatewayBackends", "mcpServers"].sort(compareStrings)
    );
    assert.deepEqual(Object.keys(shared).sort(compareStrings), [
        "autodev",
        "cocoindex-code",
        "codegraphcontext",
        "commands",
        "context7",
        "exa",
        "filesystem",
        "github",
        "googleDeveloperKnowledge",
        "lsp",
        "openaiDeveloperDocs",
        "playtest",
        "playwright",
        "xacpx"
    ]);
    // The gateway owns the remote backends; the declaration names them apart
    // from the registrations clients project.
    const backends = serverMap(document.gatewayBackends);
    assert.deepEqual(Object.keys(backends).sort(compareStrings), ["context7", "exa", "googleDeveloperKnowledge", "openaiDeveloperDocs"]);
    assert.equal(backends.context7?.url, "https://mcp.context7.com/mcp");
    assert.equal(backends.context7?.bearer_token_env_var, "CONTEXT7_API_KEY");
    assert.equal(backends.googleDeveloperKnowledge?.url, "https://developerknowledge.googleapis.com/mcp");
    assert.deepEqual(backends.googleDeveloperKnowledge?.headers, {
        "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
    });
    assert.equal(backends.exa?.url, "https://mcp.exa.ai/mcp");
    assert.equal(backends.openaiDeveloperDocs?.url, "https://developers.openai.com/mcp");
    for (const target of ["codexcli", "claudecode", "copilotcli", "antigravity-cli", "claudedesktop"]) {
        const targetServers = declared(target);
        assert.deepEqual(
            [...forbiddenServers].filter((name) => Object.hasOwn(targetServers, name)),
            []
        );
        assert.equal(Object.hasOwn(targetServers, "autodev_spawn"), false);
        for (const [name, server] of Object.entries(targetServers)) {
            if (name === "codex_app") {
                assert.ok(typeof server.command === "string");
                assert.ok(Array.isArray(server.args));
            } else if (Object.hasOwn(server, "command")) {
                assert.equal(server.command, "bash");
                assert.deepEqual(server.args, ["-lc", `${launchCommand}${name}`]);
            }
            // No client registration names a backend: every managed server
            // reaches its backend through the shared gateway.
            assert.equal(Object.hasOwn(server, "url"), false, `${target}/${name}`);
            assert.equal(Object.hasOwn(server, "bearer_token_env_var"), false, `${target}/${name}`);
            if (Object.hasOwn(shared, name)) {
                for (const key of ["command", "args"]) assert.deepEqual(server[key], shared[name]?.[key]);
            }
        }
    }
    // Every gateway backend is a registered server, and every registered
    // server that is not a local backend declares the remote one it owns.
    for (const name of Object.keys(backends)) {
        assert.ok(Object.hasOwn(shared, name), name);
    }
    assert.deepEqual(
        Object.keys(shared)
            .filter((name) => !Object.hasOwn(backends, name))
            .sort(compareStrings),
        ["autodev", "cocoindex-code", "codegraphcontext", "commands", "filesystem", "github", "lsp", "playtest", "playwright", "xacpx"]
    );
});

/**
The Codex projection of one canonical MCP server declaration.
*/
function codexProjectedServer(server: McpServer): JsonObject {
    const projected: JsonObject = {};
    for (const key of ["command", "args", "env", "url", "bearer_token_env_var", "default_tools_approval_mode", "cwd", "enabled_tools"])
        if (Object.hasOwn(server, key)) projected[key] = server[key];
    // RuleSync translates a canonical `headers` entry whose whole value is a
    // `${VAR}` reference into Codex's native `env_http_headers` table, leaving
    // literal header values in `http_headers`.
    const headers = server.headers;
    if (headers && typeof headers === "object" && Object.hasOwn(server, "headers") && !Array.isArray(headers)) {
        const environmentHeaders: Record<string, string> = {};
        const httpHeaders: Record<string, string> = {};
        for (const [header, value] of Object.entries(headers as Record<string, string>)) {
            const match = ENVIRONMENT_REFERENCE.exec(value);
            if (match?.[1]) environmentHeaders[header] = match[1];
            else httpHeaders[header] = value;
        }
        if (Object.keys(environmentHeaders).length > 0) projected.env_http_headers = environmentHeaders;
        if (Object.keys(httpHeaders).length > 0) projected.http_headers = httpHeaders;
    }
    if (server.disabled) projected.enabled = false;
    return projected;
}

/**
Every file the Codex target wrote below its output root.
*/
function codexProjectedFiles(root: string): string[] {
    const files: string[] = [];
    const walk = (directory: string): void => {
        const entries = readdirSync(directory, { withFileTypes: true });
        for (const entry of entries) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) walk(path);
            else if (entry.isFile()) files.push(relative(codexRoot, path));
        }
    };
    walk(root);
    return files;
}

test("Codex projection matches the Codex declaration without mutating the portable source", () => {
    assert.deepEqual(codexProjectedFiles(codexRoot), [".codex/config.toml"]);
    const generatedPath = join(codexRoot, ".codex/config.toml");
    const generatedSource = readFileSync(generatedPath, "utf8");
    const generatedConfig = parse(generatedSource) as Record<string, unknown>;
    const generated = serverMap(generatedConfig.mcp_servers);
    const expected = declared("codexcli");
    assert.deepEqual(Object.keys(generated).sort(compareStrings), Object.keys(expected).sort(compareStrings));
    for (const [name, server] of Object.entries(expected)) {
        // smol-toml returns null-prototype objects; normalise before strict deep
        // comparison so structural equality is checked without dropping keys.
        assert.deepEqual(toPlain(generated[name]), codexProjectedServer(server));
    }
    assert.deepEqual(readFileSync(portableConfig), portableBefore);
});

test("user-level files list exactly each target declaration and preserve non-MCP keys", () => {
    for (const [target, relativePath] of Object.entries(userLevelFiles)) {
        const servers = readMcpFile(join(home, relativePath));
        const expected = declared(target);
        assert.deepEqual(Object.keys(servers).sort(compareStrings), Object.keys(expected).sort(compareStrings), target);
        const urlKey = urlKeys[target] ?? "url";
        for (const [name, server] of Object.entries(expected)) {
            const projected = servers[name];
            assert.ok(projected, `${target}/${name} missing`);
            assert.deepEqual(projected.command, server.command);
            assert.deepEqual(projected.args, server.args);
            assert.deepEqual(projected[urlKey], server.url);
            assert.equal(Object.hasOwn(projected, "default_tools_approval_mode"), false);
        }
    }
    const claude = readJson(join(home, ".claude.json"));
    assert.equal(claude.numStartups, 3);
    assert.equal(Object.hasOwn(serverMap(claude.mcpServers), "stale"), false);
});

test("the run-scoped playtest server reaches no client's global registration", () => {
    // It serves one Playtesting run from the context the Runtime hands its
    // launcher, so a global registration could only fail to start. Codex
    // declares it disabled and enables it for the run's own role.
    assert.ok(serverMap(source().mcpServers).playtest);
    for (const relativePath of Object.values(userLevelFiles)) {
        const config = readMcpFile(join(home, relativePath));
        const isIncludesPlaytest = Object.hasOwn(config, "playtest");
        assert.equal(isIncludesPlaytest, false, relativePath);
    }
    assert.equal(declared("codexcli").playtest?.disabled, true);
});

test("standalone root clients project only orchestrator-granted MCP servers", () => {
    const contract = readJson(executionContract);
    const roles = serverMap(contract.roles);
    const orchestrator = serverMap(roles.orchestrator);
    assert.ok(Array.isArray(orchestrator.mcp));
    const expectedOrchestratorServers = (orchestrator.mcp as string[]).slice().sort(compareStrings);
    assert.deepEqual(expectedOrchestratorServers, ["autodev", "cocoindex-code", "codegraphcontext", "commands", "filesystem", "lsp", "xacpx"]);
    for (const target of ["claudecode", "claudedesktop", "copilotcli", "antigravity-cli"]) {
        assert.deepEqual(Object.keys(declared(target)).sort(compareStrings), expectedOrchestratorServers, target);
    }
    const enabledCodexServers = Object.entries(declared("codexcli"))
        .filter(([, server]) => server.disabled !== true)
        .map(([name]) => name)
        .sort(compareStrings);
    assert.deepEqual(enabledCodexServers, expectedOrchestratorServers);
});

test("Rulesync check catches edited and extra user-level servers", () => {
    assert.equal(generateUserLevel(home, "--check").status, 0);
    const editAntigravity = (targetHome: string): void => {
        const path = join(targetHome, userLevelFiles["antigravity-cli"]!);
        const document = readJson(path);
        const servers = serverMap(document.mcpServers);
        servers.lsp = { ...servers.lsp, args: ["-lc", "drifted"] };
        writeFileSync(path, JSON.stringify(document));
    };
    const addCopilotServer = (targetHome: string): void => {
        const path = join(targetHome, userLevelFiles.copilotcli!);
        const document = readJson(path);
        const servers = serverMap(document.mcpServers);
        servers.mine = { type: "stdio", command: "mine" };
        writeFileSync(path, JSON.stringify(document));
    };
    for (const [label, damage] of [
        ["edited", editAntigravity],
        ["extra", addCopilotServer]
    ] as const) {
        const targetHome = join(temporaryRoot, label);
        mkdirSync(targetHome);
        assert.equal(generateUserLevel(targetHome).status, 0);
        damage(targetHome);
        assert.notEqual(generateUserLevel(targetHome, "--check").status, 0, label);
    }
});
