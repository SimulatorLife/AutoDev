import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    checkAntigravity,
    checkCocoIndex,
    checkCodeGraphEngine,
    checkGitHubMcpServer,
    checkPlaywrightChromium,
    type DependencyDependencies,
    type DependencyOptions,
    downloadHttps,
    type GitHubMcpRelease,
    githubMcpReleaseAsset,
    installAntigravity,
    installCocoIndex,
    installGitHubMcpServer,
    installPlaywrightChromium,
    resolveDependencyOptions
} from "@simulatorlife/autodev-runtime/platform/dependencies";
import { GITHUB_MCP_RELEASE, githubMcpInstallPath } from "@simulatorlife/autodev-runtime/shared/executables";

function options(overrides: Partial<DependencyOptions> = {}): DependencyOptions {
    return {
        cocoindexVersion: "0.2.41",
        skipCocoIndex: false,
        skipPipx: false,
        skipAntigravity: false,
        skipGitHubMcp: false,
        skipPlaywrightChromium: false,
        ...overrides
    };
}

function dependencies(overrides: Partial<DependencyDependencies> = {}): DependencyDependencies {
    return {
        commandPath: () => null,
        capture: () => null,
        run: () => 0,
        fileExists: () => false,
        download: () => Promise.reject(new Error("no network in tests")),
        platform: "linux",
        arch: "x64",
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
            AUTODEV_SKIP_PIPX_INSTALL: "1",
            AUTODEV_SKIP_AGY_INSTALL: "1",
            AUTODEV_SKIP_GITHUB_MCP_INSTALL: "1",
            AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL: "1"
        }),
        {
            cocoindexVersion: "0.2.41",
            skipCocoIndex: true,
            skipPipx: true,
            skipAntigravity: true,
            skipGitHubMcp: true,
            skipPlaywrightChromium: true
        }
    );
});

test("Antigravity bootstraps through the official installer, then every install updates it to the newest release", async (t) => {
    const environment = { HOME: "/home/test", PATH: "" };
    const binary = join(environment.HOME, ".local", "bin", "agy");
    let installedVersion: string | null = null;
    const calls: string[][] = [];
    const downloads: string[][] = [];
    const dependencies_ = dependencies({
        commandPath: (command) => `/usr/bin/${command}`,
        download: async (url, file) => {
            downloads.push([url, file]);
            writeFileSync(file, "#!/bin/sh\n");
        },
        fileExists: (file) => installedVersion !== null && file === binary,
        capture: (command, arguments_, environment_) => {
            assert.equal(command, binary);
            assert.deepEqual(arguments_, ["--version"]);
            assert.equal(environment_?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
            return installedVersion === null ? null : `agy ${installedVersion}`;
        },
        run: (command, arguments_, environment_) => {
            calls.push([command, ...arguments_]);
            if (command.endsWith("/bash")) installedVersion = "1.5.15";
            if (command === binary) {
                assert.equal(environment_?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
                installedVersion = "1.6.0";
            }
            return 0;
        }
    });
    assert.equal(checkAntigravity(options(), dependencies_, environment), 1);
    assert.equal(await installAntigravity(options(), dependencies_, environment), 0);
    assert.deepEqual(
        downloads.map(([url]) => url),
        ["https://antigravity.google/cli/install.sh"]
    );
    assert.deepEqual(calls, [["/usr/bin/bash", downloads[0]?.[1]]]);
    assert.equal(checkAntigravity(options(), dependencies_, environment), 0);
    const lines = captureOutput(t);
    assert.equal(await installAntigravity(options(), dependencies_, environment), 0);
    t.mock.restoreAll();
    assert.deepEqual(calls[1], [binary, "update"], "an existing installation is updated, not reused as-is");
    assert.equal(downloads.length, 1, "an update never re-runs the bootstrap installer");
    assert.deepEqual(lines, ["updating Antigravity CLI 1.5.15 to the newest release\n", `ok Antigravity CLI 1.6.0 (${binary})\n`]);
    assert.equal(checkAntigravity(options(), dependencies_, environment), 0);
});

test("Antigravity overrides are operator-owned, and checks and skips never install", async () => {
    const environment = { HOME: "/home/test", AGY_CLI_PATH: "/custom/agy" };
    const dependencies_ = dependencies({
        fileExists: (file) => file === environment.AGY_CLI_PATH,
        capture: () => "1.5.15",
        run: () => {
            assert.fail("must not install or update");
        }
    });
    assert.equal(await installAntigravity(options(), dependencies_, environment), 0);
    assert.equal(checkAntigravity(options(), dependencies_, environment), 0);
    const absent = dependencies({ run: dependencies_.run });
    await assert.rejects(installAntigravity(options(), absent, environment), /override is not runnable/);
    assert.equal(checkAntigravity(options(), absent, environment), 1);
    assert.equal(await installAntigravity(options({ skipAntigravity: true }), absent, environment), 0);
    assert.equal(checkAntigravity(options({ skipAntigravity: true }), absent, environment), 0);
});

test("Antigravity installer fails closed on download or post-install verification failure", async () => {
    const environment = { HOME: "/home/test", PATH: "" };
    const dependencies_ = dependencies({
        commandPath: (command) => `/usr/bin/${command}`,
        run: () => assert.fail("a failed download must not run the installer")
    });
    await assert.rejects(installAntigravity(options(), dependencies_, environment), /installer download failed: no network in tests/);
    await assert.rejects(
        installAntigravity(options(), { ...dependencies_, download: async (_url, file) => writeFileSync(file, ""), run: () => 0 }, environment),
        /did not produce a runnable executable/
    );
});

test("downloads refuse any location that is not HTTPS before connecting", async () => {
    const file = join(tmpdir(), "never-written");
    await assert.rejects(
        downloadHttps("http://example.invalid/archive.tar.gz", file, 1000),
        /refusing a non-HTTPS download location \(http:\/\/example\.invalid\)/u
    );
    await assert.rejects(downloadHttps("file:///etc/passwd", file, 1000), /refusing a non-HTTPS download location/u);
});

/**
A home whose `~/.local/bin/ccc` the shared resolver finds once `place` runs.
*/
function withCocoIndexHome(run: (home: string, environment: NodeJS.ProcessEnv, place: () => void) => void): void {
    const home = mkdtempSync(join(tmpdir(), "autodev-ccc-home-"));
    try {
        const place = () => {
            mkdirSync(join(home, ".local", "bin"), { recursive: true });
            writeFileSync(join(home, ".local", "bin", "ccc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        };
        run(home, { PATH: "", HOME: home }, place);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

test("CocoIndex installation uses typed pipx and Homebrew boundaries and verifies the pinned version", (t) => {
    withCocoIndexHome((home, environment, place) => {
        let isPipx = false;
        const calls: string[][] = [];
        captureOutput(t);
        const result = installCocoIndex(
            options(),
            dependencies({
                commandPath: (command) =>
                    command === "brew" ? "/opt/homebrew/bin/brew" : command === "pipx" && isPipx ? "/opt/homebrew/bin/pipx" : null,
                capture: (command, arguments_) => (command === join(home, ".local", "bin", "ccc") && arguments_[0] === "version" ? "0.2.41\n" : null),
                run: (command, arguments_) => {
                    calls.push([command, ...arguments_]);
                    if (command.endsWith("/brew")) isPipx = true;
                    if (arguments_[0] === "install" && command.endsWith("/pipx")) place();
                    return 0;
                }
            }),
            environment
        );
        t.mock.restoreAll();
        assert.equal(result, 0);
        assert.deepEqual(calls, [
            ["/opt/homebrew/bin/brew", "install", "pipx"],
            ["/opt/homebrew/bin/pipx", "ensurepath"],
            ["/opt/homebrew/bin/pipx", "install", "cocoindex-code[full]==0.2.41"]
        ]);
    });
});

test("CocoIndex installation falls back to a python user install of pipx when Homebrew is absent", (t) => {
    withCocoIndexHome((home, environment, place) => {
        let isPipx = false;
        const calls: string[][] = [];
        captureOutput(t);
        const result = installCocoIndex(
            options(),
            dependencies({
                commandPath: (command) =>
                    command === "python3" ? "/usr/bin/python3" : command === "pipx" && isPipx ? "/home/test/.local/bin/pipx" : null,
                capture: (command) => (command === join(home, ".local", "bin", "ccc") ? "0.2.41" : null),
                run: (command, arguments_) => {
                    calls.push([command, ...arguments_]);
                    if (arguments_.join(" ") === "-m pip install --user pipx") isPipx = true;
                    if (arguments_[0] === "install" && command.endsWith("/pipx")) place();
                    return 0;
                }
            }),
            environment
        );
        t.mock.restoreAll();
        assert.equal(result, 0);
        assert.deepEqual(calls, [
            ["/usr/bin/python3", "-m", "pip", "install", "--user", "pipx"],
            ["/home/test/.local/bin/pipx", "ensurepath"],
            ["/home/test/.local/bin/pipx", "install", "cocoindex-code[full]==0.2.41"]
        ]);
    });
});

test("macOS native installs replace a non-Apple clang from PATH", (t) => {
    withCocoIndexHome((home, environment, place) => {
        let installEnvironment: NodeJS.ProcessEnv | undefined;
        captureOutput(t);
        const result = installCocoIndex(
            options(),
            dependencies({
                commandPath: (command) =>
                    command === "pipx" ? "/opt/homebrew/bin/pipx" : command === "clang" ? "/opt/homebrew/opt/llvm/bin/clang" : null,
                capture: (command) =>
                    command === "/opt/homebrew/opt/llvm/bin/clang"
                        ? "Homebrew clang version 18"
                        : command === join(home, ".local", "bin", "ccc")
                          ? "0.2.41"
                          : null,
                run: (_command, arguments_, environment_) => {
                    if (arguments_[0] === "install") {
                        installEnvironment = environment_;
                        place();
                    }
                    return 0;
                },
                fileExists: (filePath) => filePath === "/usr/bin/clang" || filePath === "/usr/bin/clang++",
                platform: "darwin"
            }),
            environment
        );
        t.mock.restoreAll();
        assert.equal(result, 0);
        assert.equal(installEnvironment?.CC, "/usr/bin/clang");
        assert.equal(installEnvironment?.CXX, "/usr/bin/clang++");
    });
});

test("an installed ccc of another version is reinstalled at the pinned version, and the check reports the drift", (t) => {
    withCocoIndexHome((home, environment, place) => {
        place();
        let version = "0.2.30";
        const calls: string[][] = [];
        const dependencies_ = dependencies({
            commandPath: (command) => (command === "pipx" ? "/usr/bin/pipx" : null),
            capture: () => version,
            run: (command, arguments_) => {
                calls.push([command, ...arguments_]);
                if (arguments_[0] === "install") version = "0.2.41";
                return 0;
            }
        });
        const lines = captureOutput(t);
        assert.equal(checkCocoIndex(options(), environment, dependencies_), 1);
        assert.equal(installCocoIndex(options(), dependencies_, environment), 0);
        assert.equal(checkCocoIndex(options(), environment, dependencies_), 0);
        assert.equal(installCocoIndex(options(), dependencies_, environment), 0);
        t.mock.restoreAll();
        const ccc = join(home, ".local", "bin", "ccc");
        assert.deepEqual(calls, [["/usr/bin/pipx", "install", "--force", "cocoindex-code[full]==0.2.41"]]);
        assert.equal(lines[0], `drifted CocoIndex Code at ${ccc}: found 0.2.30, expected 0.2.41; run the AutoDev installer\n`);
        assert.equal(lines.at(-1), `ok CocoIndex Code 0.2.41 (${ccc})\n`, "a matching installation is reused");
    });
});

test("CocoIndex installation fails closed when pipx fails or leaves another version, and an override is never installed over", (t) => {
    withCocoIndexHome((home, environment, place) => {
        captureOutput(t);
        const pipx = { commandPath: (command: string) => (command === "pipx" ? "/usr/bin/pipx" : null) };
        assert.throws(() => installCocoIndex(options(), dependencies({ ...pipx, run: () => 1 }), environment), /CocoIndex Code installation failed/u);
        place();
        assert.throws(
            () => installCocoIndex(options(), dependencies({ ...pipx, capture: () => "0.2.30" }), environment),
            /did not produce ccc 0\.2\.41 \(found 0\.2\.30\)/u
        );
        const override = { ...environment, AUTODEV_COCOINDEX_BIN: join(home, ".local", "bin", "ccc") };
        const never = dependencies({ capture: () => "0.3.0", run: () => assert.fail("an override must not be installed over") });
        assert.equal(installCocoIndex(options(), never, override), 0);
        assert.equal(checkCocoIndex(options(), override, never), 0);
        assert.throws(() => installCocoIndex(options(), dependencies({ run: never.run }), override), /override is not runnable/u);
        t.mock.restoreAll();
    });
});

test("the CocoIndex check honors an explicit skip and fails closed when the tool is missing", () => {
    assert.equal(checkCocoIndex(options({ skipCocoIndex: true }), emptyEnvironment()), 0);
    assert.equal(checkCocoIndex(options(), emptyEnvironment()), 1);
});

test("the code graph check loads the native parser backend the Runtime's pnpm install provides", (t) => {
    const lines = captureOutput(t);
    const status = checkCodeGraphEngine();
    t.mock.restoreAll();
    assert.equal(status, 0);
    assert.deepEqual(lines, ["ok code graph native parser backend\n"]);
});

test("the CocoIndex check finds the pipx install the MCP launcher finds", () => {
    // pipx installs into `~/.local/bin`, which a shell profile puts on PATH and
    // a bare process does not. The checks used to look at PATH alone, so they
    // reported an installed tool as missing on a machine where the launcher
    // started it every day.
    const home = mkdtempSync(join(tmpdir(), "autodev-deps-home-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ccc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const environment: NodeJS.ProcessEnv = { PATH: "", HOME: home };
    assert.equal(checkCocoIndex(options(), environment, dependencies({ capture: () => "0.2.41" })), 0);
    rmSync(home, { recursive: true, force: true });
});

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

const GITHUB_MCP_BODY = "#!/bin/sh\necho 'GitHub MCP Server'\n";

/**
A one-asset release whose digest is the digest of {@link GITHUB_MCP_BODY}, so
an installer whose download and extraction write that body verifies it.
*/
const testRelease: GitHubMcpRelease = {
    version: "9.9.9",
    assets: {
        "linux-x64": {
            name: "github-mcp-server_Linux_x86_64.tar.gz",
            sha256: createHash("sha256").update(GITHUB_MCP_BODY).digest("hex")
        }
    }
};

/**
An AutoDev home of its own and an environment that finds nothing elsewhere.
*/
async function withAutodevHome(run: (home: string, environment: NodeJS.ProcessEnv) => void | Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "autodev-github-mcp-home-"));
    try {
        await run(home, { PATH: join(home, "empty"), HOME: home, AUTODEV_HOME: join(home, ".autodev") });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

/**
Dependencies whose download writes `archiveBody` (or fails when
`downloadFails`) and whose tar extracts a runnable `github-mcp-server` unless
`extracts` is false.
*/
function releaseDependencies(settings: { archiveBody?: string; downloadFails?: boolean; extracts?: boolean } = {}) {
    const runs: string[][] = [];
    const downloads: string[] = [];
    const dependencies_ = dependencies({
        commandPath: (command) => (command === "tar" ? `/usr/bin/${command}` : null),
        fileExists: (file) => existsSync(file),
        download: async (url, file) => {
            downloads.push(url);
            if (settings.downloadFails) throw new Error("HTTP 404 from github.com");
            writeFileSync(file, settings.archiveBody ?? GITHUB_MCP_BODY);
        },
        run: (command, arguments_) => {
            runs.push([command, ...arguments_]);
            if (command === "/usr/bin/tar" && settings.extracts !== false) {
                const archive = arguments_[1]!;
                writeFileSync(join(arguments_[3]!, "github-mcp-server"), readFileSync(archive), { mode: 0o755 });
            }
            return 0;
        }
    });
    return { dependencies: dependencies_, runs, downloads };
}

test("the GitHub MCP release pins one version and a SHA-256 digest for every published platform archive", () => {
    assert.match(GITHUB_MCP_RELEASE.version, /^\d+\.\d+\.\d+$/u);
    const assets = Object.entries(GITHUB_MCP_RELEASE.assets);
    assert.deepEqual(
        assets.map(([key]) => key),
        ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-ia32", "linux-x64", "win32-arm64", "win32-ia32", "win32-x64"]
    );
    for (const [, asset] of assets) assert.match(asset.sha256, /^[0-9a-f]{64}$/u);
    assert.equal(githubMcpReleaseAsset("darwin", "arm64").name, "github-mcp-server_Darwin_arm64.tar.gz");
    assert.equal(githubMcpReleaseAsset("win32", "x64").name, "github-mcp-server_Windows_x86_64.zip");
    assert.throws(() => githubMcpReleaseAsset("freebsd", "x64"), /publishes no archive for freebsd-x64/u);
});

test("a missing GitHub MCP server is installed from its pinned official release after its digest verifies", async (t) => {
    await withAutodevHome(async (home, environment) => {
        const stale = join(home, ".autodev", "tools", "github-mcp-server", "1.0.0");
        mkdirSync(stale, { recursive: true });
        const { dependencies: dependencies_, runs, downloads } = releaseDependencies();
        captureOutput(t);
        assert.equal(await installGitHubMcpServer(options(), dependencies_, environment, testRelease), 0);
        t.mock.restoreAll();
        const target = join(home, ".autodev", "tools", "github-mcp-server", "9.9.9", "github-mcp-server");
        assert.equal(readFileSync(target, "utf8"), GITHUB_MCP_BODY);
        assert.equal(existsSync(stale), false, "an earlier release AutoDev installed is removed");
        assert.deepEqual(downloads, ["https://github.com/github/github-mcp-server/releases/download/v9.9.9/github-mcp-server_Linux_x86_64.tar.gz"]);
        assert.equal(runs[0]?.[0], "/usr/bin/tar");
        assert.equal(runs.length, 1);
        assert.equal(await installGitHubMcpServer(options(), releaseDependencies().dependencies, environment, testRelease), 0);
    });
});

test("an installed copy on PATH is not adopted in place of the pinned release", async (t) => {
    await withAutodevHome((home, environment) => {
        const bin = join(home, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "github-mcp-server"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const lines = captureOutput(t);
        assert.equal(checkGitHubMcpServer(options(), { ...environment, PATH: bin }), 1);
        t.mock.restoreAll();
        assert.deepEqual(lines, ["missing GitHub MCP server (github-mcp-server); run the AutoDev installer\n"]);
    });
});

test("GitHub MCP server installation fails closed on a failed download, a digest mismatch, missing tools or an empty archive", async (t) => {
    await withAutodevHome(async (home, environment) => {
        captureOutput(t);
        await assert.rejects(
            installGitHubMcpServer(options(), releaseDependencies({ downloadFails: true }).dependencies, environment, testRelease),
            /GitHub MCP server download failed: HTTP 404 from github\.com/u
        );
        await assert.rejects(
            installGitHubMcpServer(options(), releaseDependencies({ archiveBody: "tampered" }).dependencies, environment, testRelease),
            /digest mismatch for github-mcp-server_Linux_x86_64\.tar\.gz/u
        );
        await assert.rejects(
            installGitHubMcpServer(options(), releaseDependencies({ extracts: false }).dependencies, environment, testRelease),
            /holds no github-mcp-server/u
        );
        await assert.rejects(installGitHubMcpServer(options(), dependencies(), environment, testRelease), /requires tar/u);
        await assert.rejects(
            installGitHubMcpServer(options(), { ...releaseDependencies().dependencies, arch: "arm64" }, environment, testRelease),
            /publishes no archive for linux-arm64/u
        );
        t.mock.restoreAll();
        assert.equal(existsSync(join(home, ".autodev", "tools", "github-mcp-server", "9.9.9", "github-mcp-server")), false);
    });
});

test("the GitHub MCP server check reports the pinned release, absence, a broken override and a skip", async (t) => {
    await withAutodevHome((home, environment) => {
        const lines = captureOutput(t);
        assert.equal(checkGitHubMcpServer(options(), environment), 1);
        const binary = githubMcpInstallPath(environment);
        mkdirSync(dirname(binary), { recursive: true });
        writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        assert.equal(checkGitHubMcpServer(options(), environment), 0);
        assert.equal(checkGitHubMcpServer(options(), { ...environment, AUTODEV_GITHUB_MCP_BIN: join(home, "absent") }), 1);
        assert.equal(checkGitHubMcpServer(options({ skipGitHubMcp: true }), environment), 0);
        t.mock.restoreAll();
        assert.equal(binary, join(home, ".autodev", "tools", "github-mcp-server", GITHUB_MCP_RELEASE.version, "github-mcp-server"));
        assert.deepEqual(lines, [
            "missing GitHub MCP server (github-mcp-server); run the AutoDev installer\n",
            `ok GitHub MCP server (${binary})\n`,
            `AUTODEV_GITHUB_MCP_BIN is not an executable path: ${join(home, "absent")}\n`,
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
