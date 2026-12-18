import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
    findCocoindexProjectRoot,
    GITHUB_MCP_TOOLSETS,
    githubMcpEnvironment,
    localMcpCredentialEnvironment,
    LSP_MCP_CONFIG_DIRECTORY,
    lspMcpWorkingDirectory,
    resolveCocoindexInitRoot,
    resolveMcpCommand,
    resolveMcpWorkspace,
    runMcp
} from "@simulatorlife/autodev-runtime/mcp";
import { GITHUB_MCP_RELEASE, githubMcpInstallPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { MCP_SERVER_CODE_GRAPH } from "@simulatorlife/autodev-runtime/shared/tool-names";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const mcpLauncherHook = join(repositoryRoot, "scripts", "run-autodev-mcp.sh");

/**
A `ccc` stand-in whose `init` writes the project marker the real one writes.
*/
const MOCK_CCC_INIT = 'if [ "$1" = "init" ]; then mkdir -p .cocoindex_code && touch .cocoindex_code/settings.yml; fi\n';

function hasInitializedProjectAncestor(directory: string): boolean {
    let current = resolve(directory);
    for (;;) {
        if (existsSync(join(current, ".cocoindex_code"))) return true;
        const parent = dirname(current);
        if (parent === current) return false;
        current = parent;
    }
}

function createIsolatedTemporaryDirectory(prefix: string): string {
    const candidates = Array.from(new Set(["/var/tmp", tmpdir()]));
    for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        const base = realpathSync(candidate);
        if (!hasInitializedProjectAncestor(base)) {
            try {
                return mkdtempSync(join(base, prefix));
            } catch {
                continue;
            }
        }
    }
    throw new Error("MCP launcher tests need a temporary directory outside initialized cocoindex-code projects");
}

const RUNTIME_SOURCE = join(import.meta.dirname, "..", "..", "runtime", "src");
/**
pnpm's virtual store: every package the Runtime's node_modules links to.
*/
const DEPENDENCY_STORE = realpathSync(join(import.meta.dirname, "..", "..", "node_modules", ".pnpm"));

function isRuntimeDependency(file: string): boolean {
    return realpathSync(file).startsWith(`${DEPENDENCY_STORE}/`);
}

test("MCP launcher runs Node servers from the Runtime's own dependency tree with the current Node", () => {
    const lsp = resolveMcpCommand("lsp");
    assert.equal(lsp.binary, process.execPath);
    assert.equal(isRuntimeDependency(lsp.args[0]!), true);
    assert.deepEqual(lsp.pathPrepend, [join(import.meta.dirname, "..", "..", "runtime", "node_modules", ".bin"), dirname(process.execPath)]);
    const playwright = resolveMcpCommand("playwright", {});
    assert.equal(playwright.binary, process.execPath);
    assert.equal(isRuntimeDependency(playwright.args[0]!), true);
    assert.deepEqual(playwright.args.slice(1), ["--headless", "--no-sandbox", "--isolated"]);
    assert.deepEqual(
        resolveMcpCommand("playwright", {
            AUTODEV_PLAYWRIGHT_HEADED: "1"
        }).args.slice(1),
        ["--no-sandbox", "--isolated"]
    );
    const filesystem = resolveMcpCommand("filesystem", {});
    assert.equal(filesystem.binary, process.execPath);
    assert.equal(isRuntimeDependency(filesystem.args[0]!), true);
    assert.deepEqual(
        resolveMcpCommand("cocoindex-code", {
            AUTODEV_COCOINDEX_BIN: "/custom/ccc"
        }),
        { binary: "/custom/ccc", args: ["mcp"], pathPrepend: [] }
    );
    const codeGraph = resolveMcpCommand(MCP_SERVER_CODE_GRAPH, {});
    assert.equal(codeGraph.binary, process.execPath);
    assert.deepEqual(codeGraph.args, [join(import.meta.dirname, "..", "..", "runtime", "src", "mcp", "code-graph-main.ts")]);
    assert.deepEqual(codeGraph.pathPrepend, [dirname(process.execPath)]);
});

test("Runtime-owned MCP servers run beside the launcher, whatever root the caller names", () => {
    // An inherited AUTODEV_REPO_ROOT used to choose which tree the Commands and
    // Playtest servers ran from, so a caller could point the installed launcher
    // at an editable checkout. The servers are the launcher's sibling modules.
    const environment = { AUTODEV_REPO_ROOT: "/elsewhere" };
    assert.deepEqual(resolveMcpCommand("playtest", environment).args, [join(RUNTIME_SOURCE, "playtesting", "mcp-main.ts")]);
    assert.deepEqual(resolveMcpCommand("commands", environment).args, [join(RUNTIME_SOURCE, "mcp", "commands-main.ts")]);
});

/**
A copy of the launcher hook at `<root>/<directory>/`, as the installer places it.
*/
function installHook(root: string, directory: string): string {
    const hook = join(root, directory, "run-autodev-mcp.sh");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, readFileSync(mcpLauncherHook));
    chmodSync(hook, 0o755);
    return hook;
}

test("the MCP launcher hook finds the gateway client in both Runtime layouts", () => {
    // The hook is the OS boundary the installed Codex configuration calls, and it
    // is copied into CODEX_HOME/hooks, where its root is the materialized tree.
    // Resolving only the checkout layout made MCP servers fail to start.
    const checkout = createIsolatedTemporaryDirectory("autodev-mcp-hook-checkout-");
    const materialized = createIsolatedTemporaryDirectory("autodev-mcp-hook-materialized-");
    try {
        const checkoutLauncher = join(checkout, "runtime", "src", "mcp", "gateway-client.ts");
        const materializedLauncher = join(materialized, "src", "mcp", "gateway-client.ts");
        mkdirSync(dirname(checkoutLauncher), { recursive: true });
        mkdirSync(dirname(materializedLauncher), { recursive: true });
        writeFileSync(checkoutLauncher, "export {};\n");
        writeFileSync(materializedLauncher, "export {};\n");

        for (const [root, expected, hook] of [
            [checkout, checkoutLauncher, installHook(checkout, "scripts")],
            [materialized, materializedLauncher, installHook(materialized, "hooks")]
        ] as const) {
            const seen = join(root, "seen-args");
            const fakeNode = join(root, "fake-node");
            writeFileSync(fakeNode, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${seen}"\n`);
            chmodSync(fakeNode, 0o755);

            // An inherited root names some other tree; the hook ignores it and
            // runs the Runtime it was installed beside.
            const result = spawnSync("bash", [hook, "filesystem"], {
                env: {
                    ...process.env,
                    AUTODEV_REPO_ROOT: repositoryRoot,
                    AUTODEV_NODE_BIN: fakeNode
                },
                encoding: "utf8"
            });
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), [expected, "filesystem"]);
        }
    } finally {
        rmSync(checkout, { recursive: true, force: true });
        rmSync(materialized, { recursive: true, force: true });
    }
});

test("the MCP launcher hook finds pnpm Node with a minimal PATH", () => {
    const root = createIsolatedTemporaryDirectory("autodev-mcp-hook-pnpm-node-");
    try {
        const launcher = join(root, "runtime", "src", "mcp", "gateway-client.ts");
        const pnpmBin = join(root, "pnpm", "bin");
        const seen = join(root, "seen-args");
        mkdirSync(dirname(launcher), { recursive: true });
        mkdirSync(pnpmBin, { recursive: true });
        writeFileSync(launcher, "export {};\n");
        const pnpmNode = join(pnpmBin, "node");
        writeFileSync(pnpmNode, `#!/bin/sh\nprintf '%s\\n' "$@" > "${seen}"\n`);
        chmodSync(pnpmNode, 0o755);

        const result = spawnSync("bash", [installHook(root, "scripts"), "filesystem"], {
            env: {
                HOME: root,
                PATH: "/usr/bin:/bin",
                PNPM_HOME: join(root, "pnpm")
            },
            encoding: "utf8"
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), [launcher, "filesystem"]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the MCP launcher hook reports a root that holds no gateway client", () => {
    const empty = createIsolatedTemporaryDirectory("autodev-mcp-hook-empty-");
    try {
        const fakeNode = join(empty, "fake-node");
        writeFileSync(fakeNode, "#!/usr/bin/env bash\nexit 0\n");
        chmodSync(fakeNode, 0o755);
        const result = spawnSync("bash", [installHook(empty, "hooks"), "filesystem"], {
            env: {
                ...process.env,
                AUTODEV_NODE_BIN: fakeNode
            },
            encoding: "utf8"
        });
        assert.equal(result.status, 127);
        assert.match(result.stderr, /mcp\/gateway-client\.ts not found/);
    } finally {
        rmSync(empty, { recursive: true, force: true });
    }
});

test("the MCP launcher hook runs a Playtesting run's server itself, never through the gateway", () => {
    // The playtest server's trusted run context arrives in this process's
    // environment, under the run's isolated CODEX_HOME; the gateway has neither.
    const root = createIsolatedTemporaryDirectory("autodev-mcp-hook-playtest-");
    try {
        const launcher = join(root, "src", "mcp", "launcher.ts");
        mkdirSync(dirname(launcher), { recursive: true });
        writeFileSync(launcher, "export {};\n");
        writeFileSync(join(root, "src", "mcp", "gateway-client.ts"), "export {};\n");
        const seen = join(root, "seen-args");
        const fakeNode = join(root, "fake-node");
        writeFileSync(fakeNode, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${seen}"\n`);
        chmodSync(fakeNode, 0o755);
        const result = spawnSync("bash", [installHook(root, "hooks"), "playtest"], {
            env: { ...process.env, AUTODEV_NODE_BIN: fakeNode },
            encoding: "utf8"
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), [launcher, "playtest"]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the launcher resolves installed tools from the home the server runs with", () => {
    // Observed 2026-10-31: the Antigravity bridge runs its CLI under a temporary
    // HOME, so the launcher looked for `ccc` in a home that does not hold it and
    // reported it as missing -- "AutoDev MCP binary is
    // missing or not executable: /var/folders/.../user/.local/bin/ccc" -- while
    // it was installed in the user's own home.
    const root = createIsolatedTemporaryDirectory("autodev-mcp-tool-home-");
    try {
        const toolHome = join(root, "user");
        const bin = join(toolHome, ".local", "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "ccc"), "#!/usr/bin/env bash\nexit 0\n");
        chmodSync(join(bin, "ccc"), 0o755);
        const environment = {
            HOME: toolHome,
            PATH: "/usr/bin:/bin"
        };
        assert.deepEqual(resolveMcpCommand("cocoindex-code", environment), {
            binary: join(bin, "ccc"),
            args: ["mcp"],
            pathPrepend: []
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a home with no install does not shadow the copy on PATH", () => {
    // The CocoIndex resolution answered with `$HOME/.local/bin/ccc` without
    // checking it, so under a home that holds no install it reported an
    // installed tool as missing while a working copy sat on PATH.
    const root = createIsolatedTemporaryDirectory("autodev-mcp-ccc-path-");
    try {
        const bin = join(root, "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "ccc"), "#!/usr/bin/env bash\nexit 0\n");
        chmodSync(join(bin, "ccc"), 0o755);
        assert.deepEqual(
            resolveMcpCommand("cocoindex-code", {
                HOME: join(root, "isolated"),
                PATH: bin
            }),
            { binary: join(bin, "ccc"), args: ["mcp"], pathPrepend: [] }
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("MCP launcher rejects unknown tools", () => {
    assert.throws(() => resolveMcpCommand("unknown"), /unsupported AutoDev MCP/);
});

test("runMcp auto-initializes cocoindex-code if .cocoindex_code is absent", async () => {
    const temporaryDirectory = createIsolatedTemporaryDirectory("autodev-mcp-launcher-");
    const previousCwd = process.cwd();
    try {
        const mockBin = join(temporaryDirectory, "mock-ccc");
        writeFileSync(mockBin, `#!/usr/bin/env bash\n${MOCK_CCC_INIT}exit 0\n`);
        chmodSync(mockBin, 0o755);

        process.chdir(temporaryDirectory);
        assert.equal(existsSync(join(temporaryDirectory, ".cocoindex_code")), false);

        const status = await runMcp("cocoindex-code", temporaryDirectory, {
            ...process.env,
            AUTODEV_COCOINDEX_BIN: mockBin
        });
        assert.equal(status, 0);
        assert.equal(findCocoindexProjectRoot(temporaryDirectory), temporaryDirectory);
    } finally {
        process.chdir(previousCwd);
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test("resolveMcpWorkspace keeps the caller's directory unless it declares a workspace", () => {
    assert.equal(resolveMcpWorkspace({}, "/callers/dir"), "/callers/dir");
    assert.equal(resolveMcpWorkspace({ AUTODEV_MCP_WORKSPACE: "  " }, "/callers/dir"), "/callers/dir");
});

test("resolveMcpWorkspace reports why a declared workspace is unusable", () => {
    const temporaryDirectory = createIsolatedTemporaryDirectory("autodev-mcp-workspace-");
    try {
        assert.equal(resolveMcpWorkspace({ AUTODEV_MCP_WORKSPACE: temporaryDirectory }, "/callers/dir"), temporaryDirectory);
        assert.throws(
            () => resolveMcpWorkspace({ AUTODEV_MCP_WORKSPACE: "relative/dir" }, "/callers/dir"),
            /AUTODEV_MCP_WORKSPACE must be an absolute path/
        );
        assert.throws(
            () => resolveMcpWorkspace({ AUTODEV_MCP_WORKSPACE: join(temporaryDirectory, "absent") }, "/callers/dir"),
            /AUTODEV_MCP_WORKSPACE does not exist/
        );
    } finally {
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test("findCocoindexProjectRoot agrees with the ancestor walk ccc performs", () => {
    const repository = createIsolatedTemporaryDirectory("autodev-cocoindex-root-");
    try {
        const nested = join(repository, "runtime", "src", "mcp");
        mkdirSync(nested, { recursive: true });
        assert.equal(findCocoindexProjectRoot(nested), null);

        mkdirSync(join(repository, ".cocoindex_code"));
        // A bare settings directory is ccc's user-level home, not a project.
        writeFileSync(join(repository, ".cocoindex_code", "global_settings.yml"), "");
        assert.equal(findCocoindexProjectRoot(nested), null);

        writeFileSync(join(repository, ".cocoindex_code", "settings.yml"), "");
        assert.equal(findCocoindexProjectRoot(nested), repository);
        assert.equal(findCocoindexProjectRoot(repository), repository);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("resolveCocoindexInitRoot initializes where ccc init would, and never the home directory", () => {
    const home = realpathSync(createIsolatedTemporaryDirectory("autodev-cocoindex-home-"));
    try {
        mkdirSync(join(home, ".cocoindex_code"));
        writeFileSync(join(home, ".cocoindex_code", "global_settings.yml"), "");
        const plain = join(home, "notes");
        const repository = join(home, "repo");
        const nested = join(repository, "packages", "app");
        mkdirSync(plain);
        mkdirSync(join(repository, ".git"), { recursive: true });
        mkdirSync(nested, { recursive: true });

        assert.equal(resolveCocoindexInitRoot(plain, home), plain);
        assert.equal(resolveCocoindexInitRoot(nested, home), repository);
        assert.equal(resolveCocoindexInitRoot(repository, home), repository);
        for (const covering of [home, dirname(home), "/"])
            assert.throws(
                () => resolveCocoindexInitRoot(covering, home),
                /will not index .*home directory, one of its ancestors or the filesystem root/
            );

        // ccc compares physical paths, so a symlinked spelling of the home or the
        // workspace still names the same directories.
        const alias = join(createIsolatedTemporaryDirectory("autodev-cocoindex-alias-"), "home");
        try {
            symlinkSync(home, alias);
            assert.equal(resolveCocoindexInitRoot(join(alias, "notes"), home), plain);
            assert.equal(resolveCocoindexInitRoot(nested, alias), repository);
            assert.throws(() => resolveCocoindexInitRoot(alias, home), /will not index/);
            assert.throws(() => resolveCocoindexInitRoot(home, alias), /will not index/);
        } finally {
            rmSync(dirname(alias), { recursive: true, force: true });
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("runMcp initializes a repository under a home that holds ccc's user settings", async () => {
    // ~/.cocoindex_code is ccc's user-level directory. Taking it for a project
    // skipped initialization for every workspace under the home directory, and
    // `ccc mcp` then exited with "Not in an initialized project directory".
    const home = realpathSync(createIsolatedTemporaryDirectory("autodev-mcp-home-"));
    const previousCwd = process.cwd();
    try {
        mkdirSync(join(home, ".cocoindex_code"));
        writeFileSync(join(home, ".cocoindex_code", "global_settings.yml"), "");
        const repository = join(home, "repo");
        const workspace = join(repository, "packages", "app");
        mkdirSync(join(repository, ".git"), { recursive: true });
        mkdirSync(workspace, { recursive: true });
        const mockBin = join(home, "mock-ccc");
        const seenCwd = join(home, "seen-cwd");
        writeFileSync(mockBin, `#!/usr/bin/env bash\n${MOCK_CCC_INIT}pwd > "${seenCwd}"\nexit 0\n`);
        chmodSync(mockBin, 0o755);

        process.chdir(workspace);
        const status = await runMcp("cocoindex-code", home, {
            ...process.env,
            HOME: home,
            AUTODEV_COCOINDEX_BIN: mockBin
        });
        assert.equal(status, 0);
        assert.equal(findCocoindexProjectRoot(workspace), repository);
        assert.equal(existsSync(join(home, ".cocoindex_code", "settings.yml")), false);
        assert.equal(readFileSync(seenCwd, "utf8").trim(), workspace);

        process.chdir(home);
        await assert.rejects(
            async () =>
                runMcp("cocoindex-code", home, {
                    ...process.env,
                    HOME: home,
                    AUTODEV_COCOINDEX_BIN: mockBin
                }),
            /will not index/
        );
        assert.equal(existsSync(join(home, ".cocoindex_code", "settings.yml")), false);
    } finally {
        process.chdir(previousCwd);
        rmSync(home, { recursive: true, force: true });
    }
});

test("runMcp serves cocoindex-code from the declared workspace, not the caller's directory", async () => {
    // The desktop runtime starts MCP servers from its own process directory, so
    // inheriting cwd left `ccc mcp` with no project and it exited with
    // "Not in an initialized project directory".
    const root = createIsolatedTemporaryDirectory("autodev-mcp-declared-");
    const elsewhere = createIsolatedTemporaryDirectory("autodev-mcp-caller-");
    const previousCwd = process.cwd();
    try {
        const workspace = join(root, "workspace");
        mkdirSync(workspace);
        const mockBin = join(root, "mock-ccc");
        const seenCwd = join(root, "seen-cwd");
        writeFileSync(mockBin, `#!/usr/bin/env bash\n${MOCK_CCC_INIT}pwd > "${seenCwd}"\nexit 0\n`);
        chmodSync(mockBin, 0o755);

        process.chdir(elsewhere);
        const status = await runMcp("cocoindex-code", root, {
            ...process.env,
            AUTODEV_COCOINDEX_BIN: mockBin,
            AUTODEV_MCP_WORKSPACE: workspace
        });
        assert.equal(status, 0);
        // macOS may spell a temp workspace as /tmp or /private/tmp; the spawned
        // process reports the physical cwd, which must still be the declared workspace.
        assert.equal(readFileSync(seenCwd, "utf8").trim(), realpathSync(workspace));
        assert.equal(findCocoindexProjectRoot(workspace), workspace);
        assert.equal(existsSync(join(elsewhere, ".cocoindex_code")), false);
    } finally {
        process.chdir(previousCwd);
        rmSync(root, { recursive: true, force: true });
        rmSync(elsewhere, { recursive: true, force: true });
    }
});

test("runMcp refuses a workspace it cannot initialize instead of serving the wrong project", async () => {
    const root = createIsolatedTemporaryDirectory("autodev-mcp-uninitializable-");
    const previousCwd = process.cwd();
    try {
        const workspace = join(root, "workspace");
        mkdirSync(workspace);
        const mockBin = join(root, "mock-ccc");
        writeFileSync(mockBin, "#!/usr/bin/env bash\nexit 0\n");
        chmodSync(mockBin, 0o755);

        process.chdir(root);
        await assert.rejects(
            async () =>
                runMcp("cocoindex-code", root, {
                    ...process.env,
                    AUTODEV_COCOINDEX_BIN: mockBin,
                    AUTODEV_MCP_WORKSPACE: workspace
                }),
            /AutoDev cocoindex-code has no project under .*workspace/
        );
    } finally {
        process.chdir(previousCwd);
        rmSync(root, { recursive: true, force: true });
    }
});

test("the LSP server finds the language servers AutoDev pins, whatever PATH Codex starts it with", () => {
    // Observed 2026-09-18: under Codex's environment lsp-mcp-server could not
    // spawn `typescript-language-server` (ENOENT) and exited on its first
    // TypeScript request, which agents saw as "Transport closed". The launcher
    // puts the Runtime's own bin directory and Node ahead of Codex's PATH.
    const command = resolveMcpCommand("lsp", {});
    const result = spawnSync("bash", ["-c", "command -v node; command -v typescript-language-server; command -v pyright-langserver"], {
        env: {
            PATH: [...command.pathPrepend, "/usr/bin:/bin"].join(":")
        },
        encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    const [node, typescriptServer, pythonServer] = result.stdout.trim().split("\n", 3);
    const runtimeBin = join(import.meta.dirname, "..", "..", "runtime", "node_modules", ".bin");
    assert.equal(realpathSync(node!), realpathSync(process.execPath));
    assert.equal(typescriptServer, join(runtimeBin, "typescript-language-server"));
    assert.equal(pythonServer, join(runtimeBin, "pyright-langserver"));
});

/**
Run `body` with a consumer.json holding `config`, or none when it is undefined.
*/
function withConsumerConfig(config: unknown, body: (environment: NodeJS.ProcessEnv) => void): void {
    const directory = mkdtempSync(join(tmpdir(), "autodev-lsp-consumer-"));
    try {
        const file = join(directory, "consumer.json");
        if (config !== undefined) writeFileSync(file, JSON.stringify(config));
        body({ HOME: directory, AUTODEV_HOME: directory, AUTODEV_CONSUMER_CONFIG_FILE: file });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

const RUBY_SERVER = {
    id: "ruby-lsp",
    extensions: [".rb"],
    languageIds: ["ruby"],
    command: "/opt/tools/ruby-lsp",
    args: ["--stdio"],
    rootPatterns: ["Gemfile"]
};

function consumerWithLanguageServers(servers: unknown[]): object {
    return { schema: "autodev-consumer-v1", ...withoutSchema(), lsp: { servers } };
}

function withoutSchema(): object {
    return {
        github: {
            automationRepository: null,
            defaultOwner: null,
            tokenSecretName: "AUTODEV_GITHUB_TOKEN",
            commitIdentity: { name: null, email: null }
        },
        discovery: { roots: [], includeDefaultDirectories: true },
        openlit: { organisationName: "AutoDev", organisationSlug: "autodev" },
        commandProfile: null
    };
}

test("the LSP server starts in the Runtime's configuration directory, which selects the pinned Pyright backend", () => {
    // lsp-mcp-server reads `.lsp-mcp.json`/`lsp-mcp.json` from its working
    // directory before any other location. Starting it in the workspace let a
    // repository choose the commands it spawns; the Runtime directory pins the
    // Python backend to Pyright, which needs no Python interpreter to run.
    withConsumerConfig(undefined, (environment) => {
        assert.equal(lspMcpWorkingDirectory(environment).cwd, LSP_MCP_CONFIG_DIRECTORY);
    });
    withConsumerConfig({ schema: "autodev-consumer-v1", ...withoutSchema() }, (environment) => {
        assert.equal(
            lspMcpWorkingDirectory(environment).cwd,
            LSP_MCP_CONFIG_DIRECTORY,
            "a consumer.json without lsp servers keeps the Runtime directory"
        );
    });
    assert.equal(existsSync(join(LSP_MCP_CONFIG_DIRECTORY, ".lsp-mcp.json")), false);
    const config = JSON.parse(readFileSync(join(LSP_MCP_CONFIG_DIRECTORY, "lsp-mcp.json"), "utf8")) as {
        servers: { id: string; command: string; args: string[] }[];
    };
    assert.deepEqual(
        config.servers.map(({ id, command: server, args }) => ({ id, command: server, args })),
        [{ id: "python", command: "pyright-langserver", args: ["--stdio"] }]
    );
});

test("operator language servers from consumer.json are added to the Runtime's in a private directory removed on exit", () => {
    withConsumerConfig(consumerWithLanguageServers([RUBY_SERVER]), (environment) => {
        const directory = lspMcpWorkingDirectory(environment);
        assert.notEqual(directory.cwd, LSP_MCP_CONFIG_DIRECTORY);
        assert.equal(dirname(directory.cwd), tmpdir(), "confined launches may write only temporary directories");
        const file = join(directory.cwd, "lsp-mcp.json");
        assert.equal(statSync(file).mode & 0o777, 0o600);
        const config = JSON.parse(readFileSync(file, "utf8")) as { servers: { id: string }[] };
        assert.deepEqual(
            config.servers.map(({ id }) => id),
            ["python", "ruby-lsp"]
        );
        assert.deepEqual(config.servers[1], RUBY_SERVER);
        directory.release();
        assert.equal(existsSync(directory.cwd), false);
    });
});

test("operator language servers cannot replace AutoDev's, run a relative command or repeat an id, and a broken consumer.json fails the launch", () => {
    const refused: [unknown, RegExp][] = [
        [{ ...RUBY_SERVER, id: "python" }, /provisioned by AutoDev and cannot be replaced/u],
        [{ ...RUBY_SERVER, id: "typescript" }, /provisioned by AutoDev and cannot be replaced/u],
        [{ ...RUBY_SERVER, command: "./bin/ruby-lsp" }, /bare executable name or an absolute path/u],
        [{ ...RUBY_SERVER, extensions: ["rb"] }, /Extensions must look like/u],
        [{ ...RUBY_SERVER, initializationOptions: {} }, /Unrecognized key/u]
    ];
    for (const [server, message] of refused) {
        withConsumerConfig(consumerWithLanguageServers([server]), (environment) => {
            assert.throws(() => lspMcpWorkingDirectory(environment), message);
        });
    }
    withConsumerConfig(consumerWithLanguageServers([RUBY_SERVER, RUBY_SERVER]), (environment) => {
        assert.throws(() => lspMcpWorkingDirectory(environment), /Language server ids must be unique/u);
    });
});

test("the launcher passes its caller's server arguments to the server", () => {
    // The ChatGPT gateway hands the Commands MCP its role and workspace as
    // launcher arguments. Dropping them leaves the server without a role scope;
    // forwarded, it reaches its catalogue admission check, which refuses the
    // checkout's own catalogue for the checkout workspace.
    const result = spawnSync(
        process.execPath,
        [join(repositoryRoot, "runtime/src/mcp/launcher.ts"), "commands", "--role", "validator", "--workspace", repositoryRoot],
        {
            cwd: repositoryRoot,
            env: { HOME: tmpdir(), PATH: "/usr/bin:/bin" },
            encoding: "utf8",
            input: "",
            timeout: 30_000
        }
    );
    assert.doesNotMatch(result.stderr, /requires AUTODEV_MCP_ROLE/u);
    assert.match(result.stderr, /resolves inside the authorized workspace/u);
    assert.notEqual(result.status, 0);
});

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

test("terminating the launcher stops the server it launched and the processes that server owns", async () => {
    // The MCP SDK closes a stdio client by sending the launcher SIGTERM. A
    // launcher that blocks in spawnSync dies without passing it on, leaving
    // lsp-mcp-server and its language servers running under PID 1. This
    // stand-in owns a child the way lsp-mcp-server owns its language servers,
    // and stops it only when it receives the signal itself.
    const root = createIsolatedTemporaryDirectory("autodev-mcp-terminate-");
    const pids: number[] = [];
    try {
        const workspace = join(root, "workspace");
        mkdirSync(join(workspace, ".cocoindex_code"), { recursive: true });
        writeFileSync(join(workspace, ".cocoindex_code", "settings.yml"), "");
        const pidFile = join(root, "pids");
        const server = join(root, "server");
        writeFileSync(
            server,
            `#!/usr/bin/env bash\nsleep 300 &\nchild=$!\ntrap 'kill "$child"; exit 0' TERM\necho "$$ $child" > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait "$child"\n`
        );
        chmodSync(server, 0o755);
        const launcher = spawn(process.execPath, [join(repositoryRoot, "runtime/src/mcp/launcher.ts"), "cocoindex-code"], {
            cwd: workspace,
            env: { ...process.env, AUTODEV_COCOINDEX_BIN: server, AUTODEV_MCP_WORKSPACE: workspace },
            stdio: ["pipe", "ignore", "inherit"]
        });
        const exited = once(launcher, "exit");
        const deadline = Date.now() + 15_000;
        while (!existsSync(pidFile)) {
            assert.ok(Date.now() < deadline, "the launched server never started");
            await delay(25);
        }
        pids.push(...readFileSync(pidFile, "utf8").trim().split(" ").map(Number));
        assert.ok(pids.every((pid) => isRunning(pid)));

        launcher.kill("SIGTERM");
        await exited;
        while (pids.some((pid) => isRunning(pid))) {
            assert.ok(Date.now() < deadline, `processes outlived the launcher: ${pids.filter((pid) => isRunning(pid)).join(", ")}`);
            await delay(25);
        }
    } finally {
        for (const pid of pids) if (isRunning(pid)) process.kill(pid, "SIGKILL");
        rmSync(root, { recursive: true, force: true });
    }
});

/**
A `github-mcp-server` stand-in that records the arguments it ran with and the
GitHub variables it saw.
*/
function fakeGitHubMcpServer(directory: string): { readonly binary: string; readonly seen: string } {
    const binary = join(directory, "github-mcp-server");
    const seen = join(directory, "seen");
    writeFileSync(binary, `#!/usr/bin/env bash\n{ printf 'arg=%s\\n' "$@"; env | grep -E '^(GITHUB_|AUTODEV_GITHUB_)' | sort; } > "${seen}"\n`);
    chmodSync(binary, 0o755);
    return { binary, seen };
}

test("the GitHub MCP server is the official binary, run over stdio with the granted toolsets named", () => {
    const directory = createIsolatedTemporaryDirectory("autodev-github-mcp-");
    try {
        const { binary } = fakeGitHubMcpServer(directory);
        const expected = { binary, args: ["stdio", "--toolsets", "context,repos,issues,pull_requests,users"], pathPrepend: [] };
        // An operator override and the pinned release in AutoDev's home both
        // run; a copy on the caller's PATH is never adopted in their place.
        assert.deepEqual(resolveMcpCommand("github", { AUTODEV_GITHUB_MCP_BIN: binary }), expected);
        const environment = { PATH: directory, AUTODEV_HOME: join(directory, "autodev") };
        assert.throws(() => resolveMcpCommand("github", environment), /GitHub MCP server is missing/u);
        const installed = githubMcpInstallPath(environment);
        mkdirSync(dirname(installed), { recursive: true });
        fakeGitHubMcpServer(dirname(installed));
        assert.equal(installed, join(directory, "autodev", "tools", "github-mcp-server", GITHUB_MCP_RELEASE.version, "github-mcp-server"));
        assert.deepEqual(resolveMcpCommand("github", environment), { ...expected, binary: installed });
        assert.deepEqual([...GITHUB_MCP_TOOLSETS], expected.args[2]!.split(","));
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a missing GitHub MCP server, or an override that names nothing, fails instead of running another copy", () => {
    const directory = createIsolatedTemporaryDirectory("autodev-github-mcp-missing-");
    try {
        assert.throws(
            () => resolveMcpCommand("github", { PATH: directory, AUTODEV_HOME: directory }),
            /GitHub MCP server is missing; run the AutoDev installer or set AUTODEV_GITHUB_MCP_BIN/u
        );
        fakeGitHubMcpServer(directory);
        assert.throws(
            () => resolveMcpCommand("github", { PATH: directory, AUTODEV_GITHUB_MCP_BIN: join(directory, "absent") }),
            /AUTODEV_GITHUB_MCP_BIN is not an executable path/u
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the GitHub MCP server gets the runtime token as its only credential and no inherited tool selection", () => {
    const directory = createIsolatedTemporaryDirectory("autodev-github-mcp-environment-");
    try {
        const secretFile = join(directory, "openlit-secrets.env");
        writeFileSync(secretFile, "AUTODEV_GITHUB_TOKEN=file-token\n");
        const inherited = {
            HOME: directory,
            AUTODEV_OPENLIT_SECRET_FILE: secretFile,
            AUTODEV_DISABLE_KEYCHAIN: "1",
            GITHUB_TOOLSETS: "all",
            GITHUB_TOOLS: "delete_repository",
            GITHUB_READ_ONLY: "0",
            GITHUB_PERSONAL_ACCESS_TOKEN: "inherited-token",
            KEEP: "kept"
        };
        const child = githubMcpEnvironment(inherited);
        assert.equal(child.GITHUB_PERSONAL_ACCESS_TOKEN, "file-token");
        for (const name of ["GITHUB_TOOLSETS", "GITHUB_TOOLS", "GITHUB_READ_ONLY", "AUTODEV_GITHUB_TOKEN"])
            assert.equal(child[name], undefined, name);
        assert.equal(child.KEEP, "kept");
        // A token in the process environment wins over the secret file, as for every runtime secret.
        assert.equal(githubMcpEnvironment({ ...inherited, AUTODEV_GITHUB_TOKEN: "process-token" }).GITHUB_PERSONAL_ACCESS_TOKEN, "process-token");
        // No token fails closed, whatever credential was inherited.
        assert.throws(
            () => githubMcpEnvironment({ ...inherited, AUTODEV_OPENLIT_SECRET_FILE: join(directory, "absent.env") }),
            /needs AUTODEV_GITHUB_TOKEN in the runtime secrets/u
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("GitHub gateway discovery and backend launch resolve Keychain credentials only for the GitHub server", () => {
    const environment = { USER: "fixture", AUTODEV_DISABLE_KEYCHAIN: "0" };
    const calls: string[][] = [];
    const dependencies = {
        platform: "darwin" as const,
        runSecurity: (arguments_: readonly string[]) => {
            calls.push([...arguments_]);
            return "keychain-token";
        }
    };
    assert.deepEqual(localMcpCredentialEnvironment("commands", environment, dependencies), {});
    assert.equal(calls.length, 0);
    const scoped = localMcpCredentialEnvironment("github", environment, dependencies);
    assert.deepEqual(scoped, { AUTODEV_GITHUB_TOKEN: "keychain-token" });
    assert.ok(calls[0]?.includes("AUTODEV_GITHUB_TOKEN"));
    assert.equal(githubMcpEnvironment({ ...environment, ...scoped }, dependencies).GITHUB_PERSONAL_ACCESS_TOKEN, "keychain-token");
    assert.equal(calls.length, 1, "the launcher must use the scoped token without accessing Keychain again");
    assert.equal(githubMcpEnvironment(environment, dependencies).GITHUB_PERSONAL_ACCESS_TOKEN, "keychain-token");
});

test("runMcp starts the GitHub MCP server with the granted toolsets and the runtime token", async () => {
    const directory = createIsolatedTemporaryDirectory("autodev-github-mcp-run-");
    try {
        const { binary, seen } = fakeGitHubMcpServer(directory);
        const status = await runMcp("github", directory, {
            HOME: directory,
            PATH: "/usr/bin:/bin",
            AUTODEV_MCP_WORKSPACE: directory,
            AUTODEV_GITHUB_MCP_BIN: binary,
            AUTODEV_GITHUB_TOKEN: "runtime-token",
            GITHUB_TOOLSETS: "all"
        });
        assert.equal(status, 0);
        assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), [
            "arg=stdio",
            "arg=--toolsets",
            "arg=context,repos,issues,pull_requests,users",
            "AUTODEV_GITHUB_MCP_BIN=" + binary,
            "GITHUB_PERSONAL_ACCESS_TOKEN=runtime-token"
        ]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
