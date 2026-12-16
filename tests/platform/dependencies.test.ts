import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    checkAntigravity,
    checkCocoIndex,
    checkCodeGraphContext,
    checkGitHubMcpServer,
    checkPlaywrightChromium,
    type DependencyDependencies,
    type DependencyOptions,
    installAntigravity,
    installCocoIndex,
    installCodeGraphContext,
    installGitHubMcpServer,
    installPlaywrightChromium,
    installPythonLanguageServer,
    resolveDependencyOptions
} from "@simulatorlife/autodev-runtime/platform/dependencies";
import { resolveCodeGraphContextBinary } from "@simulatorlife/autodev-runtime/shared/executables";

function options(overrides: Partial<DependencyOptions> = {}): DependencyOptions {
    return {
        cocoindexPackage: "cocoindex-code[full]==0.2.41",
        codegraphcontextPackage: "codegraphcontext==0.6.13",
        pythonLanguageServerPackage: "python-lsp-server==1.15.0",
        skipCocoIndex: false,
        skipCodeGraphContext: false,
        skipLanguageServer: false,
        skipPipx: false,
        skipAntigravity: false,
        updateAntigravity: false,
        skipGitHubMcp: false,
        skipPlaywrightChromium: false,
        ...overrides
    };
}

function dependencies(overrides: Partial<DependencyDependencies> = {}): DependencyDependencies {
    return {
        commandPath: () => null,
        codeGraphContextBinary: () => null,
        capture: () => null,
        run: () => 0,
        fileExists: () => false,
        platform: "linux",
        playwrightChromium: () => null,
        playwrightCli: () => "/runtime/node_modules/playwright-core/cli.js",
        ...overrides
    };
}

/**
An environment in which neither resolver finds anything.

The checks resolve the tools the way the MCP launcher does -- through the
shared resolvers, which look in `~/.local/bin` as well as on PATH -- so a
check that meant to assert "missing" has to say where it is looking.
*/
function emptyEnvironment(): NodeJS.ProcessEnv {
    return { PATH: "", HOME: "/nonexistent-home" };
}

test("dependency options read the installer skip switches", () => {
    assert.deepEqual(
        resolveDependencyOptions({
            AUTODEV_SKIP_COCOINDEX_INSTALL: "1",
            AUTODEV_SKIP_CODEGRAPHCONTEXT_INSTALL: "1",
            AUTODEV_SKIP_LSP_INSTALL: "1",
            AUTODEV_SKIP_PIPX_INSTALL: "1",
            AUTODEV_SKIP_AGY_INSTALL: "1",
            AUTODEV_UPDATE_AGY: "1",
            AUTODEV_SKIP_GITHUB_MCP_INSTALL: "1",
            AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL: "1",
            AUTODEV_CODEGRAPHCONTEXT_BIN: "/custom/codegraphcontext"
        }),
        {
            cocoindexPackage: "cocoindex-code[full]==0.2.41",
            codegraphcontextPackage: "codegraphcontext==0.6.13",
            pythonLanguageServerPackage: "python-lsp-server==1.15.0",
            skipCocoIndex: true,
            skipCodeGraphContext: true,
            skipLanguageServer: true,
            codegraphcontextBin: "/custom/codegraphcontext",
            skipPipx: true,
            skipAntigravity: true,
            updateAntigravity: true,
            skipGitHubMcp: true,
            skipPlaywrightChromium: true
        }
    );
});

test("Antigravity bootstraps once through the official installer and verifies the resolved binary", () => {
    const environment = { HOME: "/home/test", PATH: "" };
    const binary = join(environment.HOME, ".local", "bin", "agy");
    let isInstalled = false;
    const calls: string[][] = [];
    const dependencies_ = dependencies({
        commandPath: (command) => `/usr/bin/${command}`,
        fileExists: (file) => isInstalled && file === binary,
        capture: (command, arguments_, environment_) => {
            assert.equal(command, binary);
            assert.deepEqual(arguments_, ["--version"]);
            assert.equal(environment_?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
            return isInstalled ? "agy 1.5.15" : null;
        },
        run: (command, arguments_) => {
            calls.push([command, ...arguments_]);
            if (command.endsWith("/bash")) isInstalled = true;
            return 0;
        }
    });
    assert.equal(checkAntigravity(options(), dependencies_, environment), 1);
    assert.equal(installAntigravity(options(), dependencies_, environment), 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.[0], "/usr/bin/curl");
    assert.equal(calls[0]?.at(-1), "https://antigravity.google/cli/install.sh");
    assert.equal(calls[1]?.[0], "/usr/bin/bash");
    assert.equal(calls[1]?.[1], calls[0]?.at(-2));
    assert.equal(checkAntigravity(options(), dependencies_, environment), 0);
    assert.equal(installAntigravity(options(), dependencies_, environment), 0);
    assert.equal(calls.length, 2, "healthy installations are reused");
    assert.equal(installAntigravity(options({ updateAntigravity: true }), dependencies_, environment), 0);
    assert.deepEqual(calls[2], [binary, "update"]);
});

test("Antigravity overrides are operator-owned, and checks and skips never install", () => {
    const environment = { HOME: "/home/test", AGY_CLI_PATH: "/custom/agy" };
    const dependencies_ = dependencies({
        fileExists: (file) => file === environment.AGY_CLI_PATH,
        capture: () => "1.5.15",
        run: () => {
            assert.fail("must not install or update");
        }
    });
    assert.equal(installAntigravity(options({ updateAntigravity: true }), dependencies_, environment), 0);
    assert.equal(checkAntigravity(options(), dependencies_, environment), 0);
    const absent = dependencies({ run: dependencies_.run });
    assert.throws(() => installAntigravity(options(), absent, environment), /override is not runnable/);
    assert.equal(checkAntigravity(options(), absent, environment), 1);
    assert.equal(installAntigravity(options({ skipAntigravity: true }), absent, environment), 0);
    assert.equal(checkAntigravity(options({ skipAntigravity: true }), absent, environment), 0);
});

test("Antigravity installer fails closed on download or post-install verification failure", () => {
    const environment = { HOME: "/home/test", PATH: "" };
    const dependencies_ = dependencies({
        commandPath: (command) => `/usr/bin/${command}`,
        run: () => 1
    });
    assert.throws(() => installAntigravity(options(), dependencies_, environment), /download failed/);
    assert.throws(() => installAntigravity(options(), { ...dependencies_, run: () => 0 }, environment), /did not produce a runnable executable/);
});

test("CocoIndex installation uses typed pipx and Homebrew boundaries", () => {
    let isPipx = false;
    const calls: string[][] = [];
    const result = installCocoIndex(
        options(),
        dependencies({
            commandPath: (command) =>
                command === "brew" ? "/opt/homebrew/bin/brew" : command === "pipx" && isPipx ? "/opt/homebrew/bin/pipx" : null,
            run: (command, arguments_) => {
                calls.push([command, ...arguments_]);
                if (command === "brew" || command.endsWith("/brew")) isPipx = true;
                return 0;
            }
        })
    );
    assert.equal(result, 0);
    assert.deepEqual(calls, [
        ["/opt/homebrew/bin/brew", "install", "pipx"],
        ["/opt/homebrew/bin/pipx", "ensurepath"],
        ["/opt/homebrew/bin/pipx", "install", "cocoindex-code[full]==0.2.41"]
    ]);
});

test("CodeGraphContext installation uses typed pipx and respects skip and bin override", (t) => {
    const { binary, venvPython } = codeGraphFixture(t);
    assert.equal(installCodeGraphContext(options({ skipCodeGraphContext: true }), dependencies()), 0);
    assert.equal(
        installCodeGraphContext(
            options({ codegraphcontextBin: "/opt/bin/codegraphcontext" }),
            dependencies({ fileExists: (f) => f === "/opt/bin/codegraphcontext" })
        ),
        0
    );
    assert.throws(
        () => installCodeGraphContext(options({ codegraphcontextBin: "/missing/codegraphcontext" }), dependencies({ fileExists: () => false })),
        /missing or not executable at AUTODEV_CODEGRAPHCONTEXT_BIN/
    );
    let isPipx = false;
    let isInstalled = false;
    const calls: string[][] = [];
    const result = installCodeGraphContext(
        options(),
        dependencies({
            codeGraphContextBinary: () => (isInstalled ? binary : null),
            capture: (command) => (command === venvPython ? "0.6.13" : null),
            commandPath: (command) =>
                command === "brew"
                    ? "/opt/homebrew/bin/brew"
                    : command === "pipx" && isPipx
                      ? "/opt/homebrew/bin/pipx"
                      : command === "codegraphcontext"
                        ? "/usr/local/bin/codegraphcontext"
                        : null,
            run: (command, arguments_) => {
                calls.push([command, ...arguments_]);
                if (command === "brew" || command.endsWith("/brew")) isPipx = true;
                if (arguments_.includes("codegraphcontext==0.6.13")) isInstalled = true;
                return 0;
            }
        })
    );
    assert.equal(result, 0);
    assert.deepEqual(calls, [
        ["/opt/homebrew/bin/brew", "install", "pipx"],
        ["/opt/homebrew/bin/pipx", "ensurepath"],
        ["/opt/homebrew/bin/pipx", "install", "--upgrade", "codegraphcontext==0.6.13"]
    ]);
});

function codeGraphFixture(t: TestContext) {
    // The installer resolves the executable it runs, so the fixture has to
    // describe the physical paths a resolved executable points at.
    const temporary = mkdtempSync(join(tmpdir(), "autodev-cgc-pipx-home-"));
    const base = realpathSync(temporary);
    t.after(() => rmSync(base, { recursive: true, force: true }));

    const pipxHome = join(base, "pipx");
    const venv = join(pipxHome, "venvs", "codegraphcontext");
    const scripts = join(venv, "bin");
    const packageDirectory = join(venv, "lib", "python3.13", "site-packages", "codegraphcontext");
    const binaryDirectory = join(base, "bin");
    mkdirSync(packageDirectory, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    mkdirSync(binaryDirectory);
    const venvBinary = join(scripts, "codegraphcontext");
    const venvPython = join(scripts, "python");
    const binary = join(binaryDirectory, "codegraphcontext");
    writeFileSync(venvBinary, "", { mode: 0o755 });
    writeFileSync(venvPython, "");
    symlinkSync(venvBinary, binary);

    return { binary, venvPython, pipxHome, binaryDirectory };
}

test("an existing CodeGraphContext install is reconciled in the venv backing its executable", (t) => {
    const { binary, venvPython, pipxHome, binaryDirectory } = codeGraphFixture(t);
    let installedVersion = "0.6.14";
    const calls: string[][] = [];
    const result = installCodeGraphContext(
        options(),
        dependencies({
            commandPath: (command) => (command === "pipx" ? "/opt/homebrew/bin/pipx" : null),
            codeGraphContextBinary: () => binary,
            capture: (command, arguments_) => (command === venvPython && arguments_.includes("-I") ? installedVersion : null),
            run: (command, arguments_, environment) => {
                calls.push([command, ...arguments_]);
                assert.equal(environment?.PIPX_HOME, pipxHome);
                assert.equal(environment?.PIPX_BIN_DIR, binaryDirectory);
                installedVersion = "0.6.13";
                return 0;
            }
        })
    );
    assert.equal(result, 0);
    assert.deepEqual(calls, [["/opt/homebrew/bin/pipx", "install", "--upgrade", "codegraphcontext==0.6.13"]]);
});

test("a successful pipx reconciliation must leave the pinned CodeGraphContext version active", (t) => {
    const { binary, venvPython } = codeGraphFixture(t);
    assert.throws(
        () =>
            installCodeGraphContext(
                options(),
                dependencies({
                    commandPath: (command) => (command === "pipx" ? "/opt/bin/pipx" : null),
                    codeGraphContextBinary: () => binary,
                    capture: (command, arguments_) => (command === venvPython && arguments_.includes("-I") ? "0.6.14" : null),
                    run: () => 0
                })
            ),
        /did not reach pinned version 0.6.13 after pipx installation/
    );
});

test("an existing CodeGraphContext install at the pinned version is left in place", (t) => {
    const { binary, venvPython } = codeGraphFixture(t);
    const result = installCodeGraphContext(
        options(),
        dependencies({
            commandPath: (command) => (command === "pipx" ? "/opt/bin/pipx" : null),
            codeGraphContextBinary: () => binary,
            capture: (command, arguments_) => (command === venvPython && arguments_.includes("-I") ? "0.6.13" : null),
            run: () => assert.fail("a pinned installation should not be reinstalled")
        })
    );
    assert.equal(result, 0);
});

test("macOS CodeGraphContext installation provisions FalkorDB's OpenMP runtime before pipx", (t) => {
    const { binary, venvPython } = codeGraphFixture(t);
    const calls: string[][] = [];
    let isLibompInstalled = false;
    let isCodeGraphInstalled = false;
    const fixture = dependencies({
        platform: "darwin",
        commandPath: (command) => {
            if (command === "brew") return "/opt/homebrew/bin/brew";
            if (command === "pipx") return "/opt/homebrew/bin/pipx";
            return null;
        },
        codeGraphContextBinary: () => (isCodeGraphInstalled ? binary : null),
        capture: (command, arguments_) => {
            if (isLibompInstalled && arguments_.join(" ") === "list --versions libomp") return "libomp 22.0.0";
            if (isCodeGraphInstalled && command === venvPython && arguments_.includes("-I")) {
                return "0.6.13";
            }
            return null;
        },
        run: (command, arguments_) => {
            calls.push([command, ...arguments_]);
            if (arguments_.join(" ") === "install libomp") isLibompInstalled = true;
            if (arguments_.includes("codegraphcontext==0.6.13")) isCodeGraphInstalled = true;
            return 0;
        }
    });
    assert.equal(installCodeGraphContext(options(), fixture), 0);
    assert.deepEqual(calls, [
        ["/opt/homebrew/bin/brew", "install", "libomp"],
        ["/opt/homebrew/bin/pipx", "install", "--upgrade", "codegraphcontext==0.6.13"]
    ]);
    assert.equal(installCodeGraphContext(options(), fixture), 0);
    assert.equal(calls.length, 2, "existing dependencies must not be reinstalled");
    isLibompInstalled = false;
    assert.equal(installCodeGraphContext(options(), fixture), 0);
    assert.deepEqual(calls[2], ["/opt/homebrew/bin/brew", "install", "libomp"]);
    isLibompInstalled = false;
    assert.equal(installCodeGraphContext(options(), { ...fixture, run: () => 7 }), 7);
});

test("macOS native installs replace a non-Apple clang from PATH", (t) => {
    const { binary, venvPython } = codeGraphFixture(t);
    let isInstalled = false;
    let installEnvironment: NodeJS.ProcessEnv | undefined;
    const result = installCodeGraphContext(
        options(),
        dependencies({
            codeGraphContextBinary: () => (isInstalled ? binary : null),
            commandPath: (command) =>
                command === "pipx" ? "/opt/homebrew/bin/pipx" : command === "clang" ? "/opt/homebrew/opt/llvm/bin/clang" : null,
            capture: (command) =>
                command === venvPython ? "0.6.13" : command === "/opt/homebrew/opt/llvm/bin/clang" ? "Homebrew clang version 18" : null,
            run: (_command, _arguments, environment) => {
                installEnvironment = environment;
                isInstalled = true;
                return 0;
            },
            fileExists: (filePath) => filePath === "/usr/bin/clang" || filePath === "/usr/bin/clang++",
            platform: "darwin"
        })
    );
    assert.equal(result, 0);
    assert.equal(installEnvironment?.CC, "/usr/bin/clang");
    assert.equal(installEnvironment?.CXX, "/usr/bin/clang++");
});

test("Python language-server installation falls back to python user installs when Homebrew is absent", () => {
    let isPipx = false;
    const calls: string[][] = [];
    const result = installPythonLanguageServer(
        options(),
        dependencies({
            commandPath: (command) =>
                command === "python3" ? "/usr/bin/python3" : command === "pipx" && isPipx ? "/home/test/.local/bin/pipx" : null,
            run: (command, arguments_) => {
                calls.push([command, ...arguments_]);
                if (arguments_.join(" ") === "-m pip install --user pipx") isPipx = true;
                return 0;
            }
        })
    );
    assert.equal(result, 0);
    assert.deepEqual(calls, [
        ["/usr/bin/python3", "-m", "pip", "install", "--user", "pipx"],
        ["/home/test/.local/bin/pipx", "ensurepath"],
        ["/home/test/.local/bin/pipx", "install", "python-lsp-server==1.15.0"]
    ]);
});

test("dependency checks honor explicit skips and fail closed when tools are missing", () => {
    assert.equal(checkCocoIndex(options({ skipCocoIndex: true }), emptyEnvironment()), 0);
    assert.equal(checkCocoIndex(options(), emptyEnvironment()), 1);
    assert.equal(checkCodeGraphContext(options({ skipCodeGraphContext: true }), dependencies()), 0);
    assert.equal(checkCodeGraphContext(options(), dependencies(), emptyEnvironment()), 1);
    assert.equal(checkCodeGraphContext(options({ codegraphcontextBin: "/custom/cgc" }), dependencies({ fileExists: (f) => f === "/custom/cgc" })), 0);
    assert.equal(checkCodeGraphContext(options({ codegraphcontextBin: "/missing/cgc" }), dependencies({ fileExists: () => false })), 1);
});

test("CodeGraphContext resolution ignores ambient PATH and honors pipx location and explicit overrides", (t) => {
    const base = mkdtempSync(join(tmpdir(), "autodev-cgc-resolution-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));

    const home = join(base, "home");
    const globalBin = join(base, "global", "bin");
    mkdirSync(globalBin, { recursive: true });
    const globalBinary = join(globalBin, "codegraphcontext");
    writeFileSync(
        globalBinary,
        `#!/bin/sh
exit 0
`,
        { mode: 0o755 }
    );

    assert.equal(resolveCodeGraphContextBinary({ HOME: home, PATH: globalBin }), null);

    const pipxBin = join(base, "pipx", "bin");
    mkdirSync(pipxBin, { recursive: true });
    const pipxBinary = join(pipxBin, "codegraphcontext");
    writeFileSync(pipxBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(resolveCodeGraphContextBinary({ HOME: home, PIPX_BIN_DIR: pipxBin, PATH: globalBin }), pipxBinary);
    assert.equal(resolveCodeGraphContextBinary({ AUTODEV_CODEGRAPHCONTEXT_BIN: globalBinary, HOME: home, PATH: globalBin }), globalBinary);
});

test("the dependency checks find the pipx installs the MCP launcher finds", () => {
    // pipx installs into `~/.local/bin`, which a shell profile puts on PATH and
    // a bare process does not. The checks used to look at PATH alone, so they
    // reported an installed tool as missing on a machine where the launcher
    // started it every day.
    const home = mkdtempSync(join(tmpdir(), "autodev-deps-home-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    for (const command of ["codegraphcontext", "ccc"]) {
        writeFileSync(join(bin, command), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const environment: NodeJS.ProcessEnv = { PATH: "", HOME: home };
    assert.equal(checkCodeGraphContext(options(), dependencies(), environment), 0);
    assert.equal(checkCocoIndex(options(), environment), 0);
    rmSync(home, { recursive: true, force: true });
});

function placeGitHubMcpServer(binDirectory: string): string {
    mkdirSync(binDirectory, { recursive: true });
    const binary = join(binDirectory, "github-mcp-server");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    return binary;
}

/**
Dependencies whose Homebrew records each call and, when `places` is set,
installs the formula by placing the binary in the prefix's `bin`.
*/
function brewDependencies(prefix: string, settings: { brew?: string | null; places?: boolean; status?: number } = {}) {
    const runs: string[][] = [];
    const dependencies_ = dependencies({
        commandPath: (command) => (command === "brew" ? (settings.brew === undefined ? "/opt/homebrew/bin/brew" : settings.brew) : null),
        run: (command, arguments_) => {
            runs.push([command, ...arguments_]);
            if (settings.places) placeGitHubMcpServer(join(prefix, "bin"));
            return settings.status ?? 0;
        }
    });
    return { dependencies: dependencies_, runs };
}

/**
Every line written to stdout or stderr, in order, until the mocks are restored.
*/
function captureOutput(t: TestContext): string[] {
    const lines: string[] = [];
    const isWriteRecorded = (chunk: string | Uint8Array): boolean => {
        lines.push(String(chunk));
        return true;
    };
    t.mock.method(process.stdout, "write", isWriteRecorded);
    t.mock.method(process.stderr, "write", isWriteRecorded);
    return lines;
}

/**
A Homebrew prefix of its own and an environment that finds nothing elsewhere.
*/
function withHomebrewPrefix(run: (prefix: string, environment: NodeJS.ProcessEnv) => void): void {
    const prefix = mkdtempSync(join(tmpdir(), "autodev-github-mcp-brew-"));
    try {
        run(prefix, { PATH: join(prefix, "empty"), HOMEBREW_PREFIX: prefix });
    } finally {
        rmSync(prefix, { recursive: true, force: true });
    }
}

test("an installed GitHub MCP server is adopted without running Homebrew", (t) => {
    withHomebrewPrefix((prefix, environment) => {
        const binary = placeGitHubMcpServer(join(prefix, "bin"));
        const { dependencies: dependencies_, runs } = brewDependencies(prefix);
        const lines = captureOutput(t);
        assert.equal(installGitHubMcpServer(options(), dependencies_, environment), 0);
        t.mock.restoreAll();
        assert.deepEqual(runs, []);
        assert.deepEqual(lines, [`ok GitHub MCP server (${binary})\n`]);
    });
});

test("a missing GitHub MCP server is installed from its Homebrew formula", (t) => {
    withHomebrewPrefix((prefix, environment) => {
        const { dependencies: dependencies_, runs } = brewDependencies(prefix, { places: true });
        captureOutput(t);
        assert.equal(installGitHubMcpServer(options(), dependencies_, environment), 0);
        t.mock.restoreAll();
        assert.deepEqual(runs, [["/opt/homebrew/bin/brew", "install", "github-mcp-server"]]);
    });
});

test("GitHub MCP server installation fails without Homebrew, on a failed install, or when nothing runnable appears", (t) => {
    withHomebrewPrefix((prefix, environment) => {
        captureOutput(t);
        assert.throws(
            () => installGitHubMcpServer(options(), brewDependencies(prefix, { brew: null }).dependencies, environment),
            /Homebrew is required/u
        );
        assert.throws(
            () => installGitHubMcpServer(options(), brewDependencies(prefix, { status: 1 }).dependencies, environment),
            /GitHub MCP server installation failed/u
        );
        assert.throws(
            () => installGitHubMcpServer(options(), brewDependencies(prefix).dependencies, environment),
            /did not produce a runnable github-mcp-server/u
        );
        t.mock.restoreAll();
    });
});

test("the GitHub MCP server check reports presence, absence and a broken override", (t) => {
    withHomebrewPrefix((prefix, environment) => {
        const lines = captureOutput(t);
        assert.equal(checkGitHubMcpServer(options(), environment), 1);
        const binary = placeGitHubMcpServer(join(prefix, "bin"));
        assert.equal(checkGitHubMcpServer(options(), environment), 0);
        assert.equal(checkGitHubMcpServer(options(), { ...environment, AUTODEV_GITHUB_MCP_BIN: join(prefix, "absent") }), 1);
        assert.equal(checkGitHubMcpServer(options({ skipGitHubMcp: true }), environment), 0);
        t.mock.restoreAll();
        assert.deepEqual(lines, [
            "missing GitHub MCP server (github-mcp-server); run the AutoDev installer\n",
            `ok GitHub MCP server (${binary})\n`,
            `AUTODEV_GITHUB_MCP_BIN is not an executable path: ${join(prefix, "absent")}\n`,
            "skipping GitHub MCP server check (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)\n"
        ]);
    });
});

const CHROMIUM = "/cache/ms-playwright/chromium-1259/chrome";

test("an installed Playwright Chromium revision is adopted without a download", (t) => {
    const runs: string[][] = [];
    const lines = captureOutput(t);
    const result = installPlaywrightChromium(
        options(),
        dependencies({
            playwrightChromium: () => CHROMIUM,
            run: (command, arguments_) => {
                runs.push([command, ...arguments_]);
                return 0;
            }
        })
    );
    t.mock.restoreAll();
    assert.equal(result, 0);
    assert.deepEqual(runs, []);
    assert.deepEqual(lines, [`ok Playwright Chromium (${CHROMIUM})\n`]);
});

test("a missing Playwright Chromium is installed by the pinned playwright-core and verified", (t) => {
    const runs: string[][] = [];
    let installed: string | null = null;
    captureOutput(t);
    const result = installPlaywrightChromium(
        options(),
        dependencies({
            playwrightChromium: () => installed,
            run: (command, arguments_) => {
                runs.push([command, ...arguments_]);
                installed = CHROMIUM;
                return 0;
            }
        })
    );
    t.mock.restoreAll();
    assert.equal(result, 0);
    assert.deepEqual(runs, [[process.execPath, "/runtime/node_modules/playwright-core/cli.js", "install", "chromium"]]);
});

test("Playwright Chromium installation fails closed on a failed download or a missing revision, and a skip never installs", (t) => {
    captureOutput(t);
    assert.throws(() => installPlaywrightChromium(options(), dependencies({ run: () => 1 })), /Playwright Chromium installation failed/u);
    assert.throws(() => installPlaywrightChromium(options(), dependencies()), /did not produce the revision playwright-core launches/u);
    assert.equal(
        installPlaywrightChromium(
            options({ skipPlaywrightChromium: true }),
            dependencies({
                run: () => {
                    throw new Error("a skip must not install");
                }
            })
        ),
        0
    );
    t.mock.restoreAll();
});

test("the Playwright Chromium check reports presence, absence and a skip", (t) => {
    const lines = captureOutput(t);
    assert.equal(checkPlaywrightChromium(options(), dependencies()), 1);
    assert.equal(checkPlaywrightChromium(options(), dependencies({ playwrightChromium: () => CHROMIUM })), 0);
    assert.equal(checkPlaywrightChromium(options({ skipPlaywrightChromium: true }), dependencies()), 0);
    t.mock.restoreAll();
    assert.deepEqual(lines, [
        "missing Playwright Chromium for the pinned playwright-core; run the AutoDev installer\n",
        `ok Playwright Chromium (${CHROMIUM})\n`,
        "skipping Playwright Chromium check (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)\n"
    ]);
});
