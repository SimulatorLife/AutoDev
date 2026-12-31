import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    checkAntigravity,
    checkCocoIndex,
    checkCodeGraphEngine,
    checkGitHubMcpServer,
    checkPlaywrightChromium,
    checkUv,
    type DependencyDependencies,
    type DependencyOptions,
    downloadHttps,
    installAntigravity,
    installCocoIndex,
    installGitHubMcpServer,
    installPinnedRelease,
    installPlaywrightChromium,
    pinnedReleaseAsset,
    type PlaywrightBrowserDependency,
    resolveDependencyOptions
} from "@simulatorlife/autodev-runtime/platform/dependencies";
import {
    COCOINDEX_PROJECT_DIRECTORY,
    cocoIndexEnvironmentDirectory,
    cocoIndexInstallPath,
    GITHUB_MCP_RELEASE,
    pinnedCocoIndexVersion,
    type PinnedRelease,
    pinnedReleaseInstallPath,
    resolvePlaywrightMcpChromium,
    resolveRuntimePackageBin,
    UV_RELEASE
} from "@simulatorlife/autodev-runtime/shared/executables";
import type * as PlaywrightCoreModule from "playwright-core";

const PLAYWRIGHT_CORE_CLI = "/runtime/node_modules/playwright-core/cli.js";
const PLAYWRIGHT_MCP_CLI = "/runtime/node_modules/@playwright/mcp/cli.js";
const PLAYWRIGHT_CORE_CHROMIUM = "/cache/ms-playwright/chromium-1260/chrome";
const PLAYWRIGHT_MCP_CHROMIUM = "/cache/ms-playwright/chromium-1259/chrome";

test("Playwright MCP browser resolution follows the package's exact Playwright dependency", () => {
    const cli = resolveRuntimePackageBin("@playwright/mcp", "playwright-mcp");
    const mcpRequire = createRequire(cli);
    const mcpManifestPath = join(dirname(cli), "package.json");
    const mcpManifestText = readFileSync(mcpManifestPath, "utf8");
    const mcpManifest = JSON.parse(mcpManifestText) as { dependencies: { "playwright-core": string } };
    const resolvedPlaywright = mcpRequire("playwright-core/package.json") as { version: string };
    const { chromium } = mcpRequire("playwright-core") as typeof PlaywrightCoreModule;
    const expectedExecutable = chromium.executablePath();

    assert.equal(resolvedPlaywright.version, mcpManifest.dependencies["playwright-core"]);
    assert.equal(resolvePlaywrightMcpChromium(), existsSync(expectedExecutable) ? expectedExecutable : null);
});

function playwrightBrowserSet(
    playwrightCoreExecutable: () => string | null = () => null,
    playwrightMcpExecutable: () => string | null = () => null
): PlaywrightBrowserDependency[] {
    return [
        {
            name: "Playwright Chromium",
            executable: playwrightCoreExecutable,
            cli: () => PLAYWRIGHT_CORE_CLI,
            installArguments: ["install", "chromium"]
        },
        {
            name: "Playwright MCP Chromium",
            executable: playwrightMcpExecutable,
            cli: () => PLAYWRIGHT_MCP_CLI,
            installArguments: ["install-browser", "chromium"]
        }
    ];
}

function options(overrides: Partial<DependencyOptions> = {}): DependencyOptions {
    return {
        skipCocoIndex: false,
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
        playwrightBrowsers: playwrightBrowserSet(),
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
            AUTODEV_SKIP_AGY_INSTALL: "1",
            AUTODEV_SKIP_GITHUB_MCP_INSTALL: "1",
            AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL: "1"
        }),
        {
            skipCocoIndex: true,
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
Writes an executable stand-in at `file`.
*/
function placeExecutable(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

test("the CocoIndex project pins one exact release, and its lock resolves that release", () => {
    const version = pinnedCocoIndexVersion();
    assert.match(version, /^\d+\.\d+\.\d+$/u);
    const lock = readFileSync(join(COCOINDEX_PROJECT_DIRECTORY, "uv.lock"), "utf8");
    assert.match(lock, new RegExp(RegExp.escape(`[[package]]\nname = "cocoindex-code"\nversion = "${version}"`), "u"));
    assert.doesNotMatch(lock, /source = \{ (?:git|path|directory) = /u, "every locked package comes from the index with hashes");
});

test("CocoIndex is synced from the hash-locked project by the pinned uv into AutoDev-owned locations, on every install", async (t) => {
    await withAutodevHome((home, environment) => {
        const uv = pinnedReleaseInstallPath(UV_RELEASE, environment);
        placeExecutable(uv);
        const stale = join(home, ".autodev", "tools", "cocoindex-code", "0123456789abcdef");
        mkdirSync(stale, { recursive: true });
        const ccc = cocoIndexInstallPath(environment);
        const version = pinnedCocoIndexVersion();
        const syncs: { arguments_: readonly string[]; environment: NodeJS.ProcessEnv | undefined }[] = [];
        const dependencies_ = dependencies({
            capture: (command, arguments_) => {
                assert.deepEqual([command, ...arguments_], [ccc, "version"]);
                return version;
            },
            run: (command, arguments_, environment_) => {
                assert.equal(command, uv);
                syncs.push({ arguments_, environment: environment_ });
                placeExecutable(ccc);
                return 0;
            }
        });
        const lines = captureOutput(t);
        assert.equal(checkCocoIndex(options(), environment, dependencies_), 1);
        assert.equal(installCocoIndex(options(), dependencies_, environment), 0);
        assert.equal(installCocoIndex(options(), dependencies_, environment), 0);
        assert.equal(checkCocoIndex(options(), environment, dependencies_), 0);
        t.mock.restoreAll();
        assert.equal(syncs.length, 2, "an intact environment is still synced, which repairs a damaged one");
        assert.deepEqual(syncs[0]?.arguments_, [
            "sync",
            "--frozen",
            "--no-build",
            "--no-dev",
            "--no-install-project",
            "--no-progress",
            "--project",
            COCOINDEX_PROJECT_DIRECTORY
        ]);
        assert.deepEqual(syncs[0]?.environment, {
            UV_PYTHON_INSTALL_DIR: join(home, ".autodev", "tools", "python"),
            UV_PYTHON_PREFERENCE: "only-managed",
            UV_NO_CONFIG: "1",
            UV_PROJECT_ENVIRONMENT: cocoIndexEnvironmentDirectory(environment),
            UV_CACHE_DIR: join(home, ".autodev", "cache", "uv"),
            VIRTUAL_ENV: ""
        });
        assert.equal(dirname(cocoIndexEnvironmentDirectory(environment)), join(home, ".autodev", "tools", "cocoindex-code"));
        assert.equal(existsSync(stale), false, "the environment of an earlier lock is removed");
        assert.deepEqual(lines, [
            "missing CocoIndex Code environment (run the installer without AUTODEV_SKIP_COCOINDEX_INSTALL)\n",
            `syncing CocoIndex Code ${version} from its hash-locked environment\n`,
            `ok CocoIndex Code ${version} (${ccc})\n`,
            `syncing CocoIndex Code ${version} from its hash-locked environment\n`,
            `ok CocoIndex Code ${version} (${ccc})\n`,
            `ok CocoIndex Code ${version} (${ccc})\n`
        ]);
    });
});

test("CocoIndex installation fails closed without uv, on a failed sync or another version, and never installs over an override", async (t) => {
    await withAutodevHome((home, environment) => {
        const lines = captureOutput(t);
        const ccc = cocoIndexInstallPath(environment);
        assert.throws(() => installCocoIndex(options(), dependencies(), environment), /requires uv/u);
        placeExecutable(pinnedReleaseInstallPath(UV_RELEASE, environment));
        assert.throws(() => installCocoIndex(options(), dependencies({ run: () => 1 }), environment), /CocoIndex Code environment sync failed/u);
        placeExecutable(ccc);
        const syncs: string[][] = [];
        let isRebuilt = false;
        const damaged = dependencies({
            capture: () => (isRebuilt ? pinnedCocoIndexVersion() : null),
            run: (_command, arguments_) => {
                syncs.push([...arguments_]);
                isRebuilt = arguments_.includes("--reinstall");
                return 0;
            }
        });
        assert.equal(installCocoIndex(options(), damaged, environment), 0);
        assert.deepEqual(
            syncs.map((arguments_) => arguments_.includes("--reinstall")),
            [false, true],
            "a ccc that no longer runs after a sync gets every package reinstalled"
        );
        const wrongVersion = new RegExp(RegExp.escape(`did not produce ccc ${pinnedCocoIndexVersion()} (found 0.2.30)`), "u");
        assert.throws(() => installCocoIndex(options(), dependencies({ capture: () => "0.2.30" }), environment), wrongVersion);
        lines.length = 0;
        assert.equal(checkCocoIndex(options(), environment, dependencies({ capture: () => "0.2.30" })), 1);
        assert.equal(lines[0], `drifted CocoIndex Code at ${ccc}: found 0.2.30, expected ${pinnedCocoIndexVersion()}; run the AutoDev installer\n`);
        const override = { ...environment, AUTODEV_COCOINDEX_BIN: join(home, "operator", "ccc") };
        const never = dependencies({ capture: () => "0.3.0", run: () => assert.fail("an override must not be installed over") });
        assert.equal(installCocoIndex(options(), never, override), 0);
        assert.equal(checkCocoIndex(options(), override, never), 0);
        assert.throws(() => installCocoIndex(options(), dependencies({ run: never.run }), override), /override is not runnable/u);
        t.mock.restoreAll();
    });
});

test("the CocoIndex check honors a skip and never adopts a ccc on PATH", async (t) => {
    assert.equal(checkCocoIndex(options({ skipCocoIndex: true }), emptyEnvironment()), 0);
    await withAutodevHome((home, environment) => {
        const bin = join(home, ".local", "bin");
        placeExecutable(join(bin, "ccc"));
        captureOutput(t);
        assert.equal(checkCocoIndex(options(), { ...environment, PATH: bin }, dependencies({ capture: () => pinnedCocoIndexVersion() })), 1);
        t.mock.restoreAll();
    });
});

test("the code graph check loads the native parser backend the Runtime's pnpm install provides", async (t) => {
    const lines = captureOutput(t);
    const status = await checkCodeGraphEngine();
    t.mock.restoreAll();
    assert.equal(status, 0);
    assert.deepEqual(lines, ["ok code graph native parser backend\n"]);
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
const testRelease: PinnedRelease = {
    ...GITHUB_MCP_RELEASE,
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

test("the GitHub MCP release pins version 2.4.1 and its published SHA-256 digest for every platform archive", () => {
    assert.equal(GITHUB_MCP_RELEASE.version, "2.4.1");
    const assets = Object.entries(GITHUB_MCP_RELEASE.assets);
    assert.deepEqual(
        assets.map(([key]) => key),
        ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-ia32", "linux-x64", "win32-arm64", "win32-ia32", "win32-x64"]
    );
    assert.deepEqual(Object.fromEntries(assets.map(([key, asset]) => [key, asset.sha256])), {
        "darwin-arm64": "1828c3ceeca346ef8c27646b05266bb1a66748660b0c145203d38a7599812f70",
        "darwin-x64": "228ddc256e4f5b7093e194a2926f1980801bc1dc1e87c2f6118b8eaed55335f8",
        "linux-arm64": "dda9898e823dacf2da849406ca33387cf60636a2d93cff1dd85514620daa88dd",
        "linux-ia32": "be9be700ba9cec4baa84e8074654fa066c2b82e34914072ad073197be79969f1",
        "linux-x64": "0cfa5ad51b4351c33d4f8ffd81a7216a08dc30833af578d25d5df1bb8c662c17",
        "win32-arm64": "9f6a832917c337c781418643ff53ff4782dd2bc99e319c4d32c24d80f2cd5020",
        "win32-ia32": "82d78c248ad4480c833ee00309afc03e6e65414abc30bf3396eba457e4f50c6c",
        "win32-x64": "afd67ae06e307298d63335ff9621d2294e50bcdd05acf96f2437686593c87c99"
    });
    assert.equal(pinnedReleaseAsset(GITHUB_MCP_RELEASE, "darwin", "arm64").name, "github-mcp-server_Darwin_arm64.tar.gz");
    assert.equal(pinnedReleaseAsset(GITHUB_MCP_RELEASE, "win32", "x64").name, "github-mcp-server_Windows_x86_64.zip");
    assert.throws(() => pinnedReleaseAsset(GITHUB_MCP_RELEASE, "freebsd", "x64"), /github-mcp-server 2\.4\.1 publishes no archive for freebsd-x64/u);
});

test("the uv release pins a digest for every platform, using the static musl builds on Linux", () => {
    assert.match(UV_RELEASE.version, /^\d+\.\d+\.\d+$/u);
    assert.deepEqual(Object.keys(UV_RELEASE.assets), [
        "darwin-arm64",
        "darwin-x64",
        "linux-arm64",
        "linux-ia32",
        "linux-x64",
        "win32-arm64",
        "win32-ia32",
        "win32-x64"
    ]);
    for (const [key, asset] of Object.entries(UV_RELEASE.assets)) {
        assert.match(asset.sha256, /^[0-9a-f]{64}$/u);
        if (key.startsWith("linux-")) assert.match(asset.name, /-unknown-linux-musl\.tar\.gz$/u);
        assert.equal(asset.directory, key.startsWith("win32-") ? undefined : asset.name.replace(/\.tar\.gz$/u, ""));
    }
    assert.equal(pinnedReleaseInstallPath(UV_RELEASE, { AUTODEV_HOME: "/a" }, "linux"), `/a/tools/uv/${UV_RELEASE.version}/uv`);
    assert.equal(pinnedReleaseInstallPath(UV_RELEASE, { AUTODEV_HOME: "/a" }, "win32"), join("/a", "tools", "uv", UV_RELEASE.version, "uv.exe"));
});

test("a release whose archive nests the executable in a directory installs it from there, and the uv check sees it", async (t) => {
    const body = "#!/bin/sh\necho uv\n";
    const nested: PinnedRelease = {
        ...UV_RELEASE,
        assets: {
            "linux-x64": {
                name: "uv-x86_64-unknown-linux-musl.tar.gz",
                sha256: createHash("sha256").update(body).digest("hex"),
                directory: "uv-x86_64-unknown-linux-musl"
            }
        }
    };
    await withAutodevHome(async (home, environment) => {
        const lines = captureOutput(t);
        const dependencies_ = dependencies({
            commandPath: (command) => (command === "tar" ? "/usr/bin/tar" : null),
            fileExists: (file) => existsSync(file),
            download: async (_url, file) => writeFileSync(file, body),
            run: (_command, arguments_) => {
                const directory = join(arguments_[3]!, "uv-x86_64-unknown-linux-musl");
                mkdirSync(directory);
                writeFileSync(join(directory, "uv"), readFileSync(arguments_[1]!), { mode: 0o755 });
                return 0;
            }
        });
        assert.equal(checkUv(environment), 1);
        assert.equal(await installPinnedRelease(nested, dependencies_, environment), 0);
        assert.equal(checkUv(environment), 0);
        t.mock.restoreAll();
        const target = join(home, ".autodev", "tools", "uv", UV_RELEASE.version, "uv");
        assert.equal(readFileSync(target, "utf8"), body);
        assert.deepEqual(lines, [
            `missing uv ${UV_RELEASE.version}; run the AutoDev installer\n`,
            `installing uv ${UV_RELEASE.version} from its official release (uv-x86_64-unknown-linux-musl.tar.gz)\n`,
            `ok uv ${UV_RELEASE.version} (${target})\n`,
            `ok uv (${target})\n`
        ]);
    });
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
        assert.deepEqual(lines, [`missing github-mcp-server ${GITHUB_MCP_RELEASE.version}; run the AutoDev installer\n`]);
    });
});

test("GitHub MCP server installation fails closed on a failed download, a digest mismatch, missing tools or an empty archive", async (t) => {
    await withAutodevHome(async (home, environment) => {
        captureOutput(t);
        await assert.rejects(
            installGitHubMcpServer(options(), releaseDependencies({ downloadFails: true }).dependencies, environment, testRelease),
            /github-mcp-server download failed: HTTP 404 from github\.com/u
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
        const binary = pinnedReleaseInstallPath(GITHUB_MCP_RELEASE, environment);
        mkdirSync(dirname(binary), { recursive: true });
        writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        assert.equal(checkGitHubMcpServer(options(), environment), 0);
        assert.equal(checkGitHubMcpServer(options(), { ...environment, AUTODEV_GITHUB_MCP_BIN: join(home, "absent") }), 1);
        assert.equal(checkGitHubMcpServer(options({ skipGitHubMcp: true }), environment), 0);
        t.mock.restoreAll();
        assert.equal(binary, join(home, ".autodev", "tools", "github-mcp-server", GITHUB_MCP_RELEASE.version, "github-mcp-server"));
        assert.deepEqual(lines, [
            `missing github-mcp-server ${GITHUB_MCP_RELEASE.version}; run the AutoDev installer\n`,
            `ok github-mcp-server (${binary})\n`,
            `AUTODEV_GITHUB_MCP_BIN is not an executable path: ${join(home, "absent")}\n`,
            "skipping GitHub MCP server check (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)\n"
        ]);
    });
});

test("installed Playwright package Chromium builds are adopted without a download", (t) => {
    const runs: string[][] = [];
    const lines = captureOutput(t);
    const result = installPlaywrightChromium(
        options(),
        dependencies({
            playwrightBrowsers: playwrightBrowserSet(
                () => PLAYWRIGHT_CORE_CHROMIUM,
                () => PLAYWRIGHT_MCP_CHROMIUM
            ),
            run: (command, arguments_) => {
                runs.push([command, ...arguments_]);
                return 0;
            }
        })
    );
    t.mock.restoreAll();
    assert.equal(result, 0);
    assert.deepEqual(runs, []);
    assert.deepEqual(lines, [`ok Playwright Chromium (${PLAYWRIGHT_CORE_CHROMIUM})\n`, `ok Playwright MCP Chromium (${PLAYWRIGHT_MCP_CHROMIUM})\n`]);
});

test("missing Playwright package Chromium builds use their own pinned CLIs and are verified", (t) => {
    const runs: string[][] = [];
    let playwrightCoreInstalled: string | null = null;
    let playwrightMcpInstalled: string | null = null;
    captureOutput(t);
    const result = installPlaywrightChromium(
        options(),
        dependencies({
            playwrightBrowsers: playwrightBrowserSet(
                () => playwrightCoreInstalled,
                () => playwrightMcpInstalled
            ),
            run: (command, arguments_) => {
                runs.push([command, ...arguments_]);
                if (arguments_[0] === PLAYWRIGHT_CORE_CLI) playwrightCoreInstalled = PLAYWRIGHT_CORE_CHROMIUM;
                if (arguments_[0] === PLAYWRIGHT_MCP_CLI) playwrightMcpInstalled = PLAYWRIGHT_MCP_CHROMIUM;
                return 0;
            }
        })
    );
    t.mock.restoreAll();
    assert.equal(result, 0);
    assert.deepEqual(runs, [
        [process.execPath, PLAYWRIGHT_CORE_CLI, "install", "chromium"],
        [process.execPath, PLAYWRIGHT_MCP_CLI, "install-browser", "chromium"]
    ]);
    assert.deepEqual([playwrightCoreInstalled, playwrightMcpInstalled], [PLAYWRIGHT_CORE_CHROMIUM, PLAYWRIGHT_MCP_CHROMIUM]);
});

test("Playwright Chromium installation fails closed on a failed install or missing revision, and a skip never installs", (t) => {
    captureOutput(t);
    assert.throws(() => installPlaywrightChromium(options(), dependencies({ run: () => 1 })), /Playwright Chromium installation failed/u);
    assert.throws(
        () => installPlaywrightChromium(options(), dependencies({ playwrightBrowsers: playwrightBrowserSet(), run: () => 0 })),
        /Playwright Chromium installation did not produce the revision its package launches/u
    );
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

test("the Playwright Chromium check reports each package build and a skip", (t) => {
    const lines = captureOutput(t);
    assert.equal(checkPlaywrightChromium(options(), dependencies()), 1);
    const bothInstalled = dependencies({
        playwrightBrowsers: playwrightBrowserSet(
            () => PLAYWRIGHT_CORE_CHROMIUM,
            () => PLAYWRIGHT_MCP_CHROMIUM
        )
    });
    assert.equal(checkPlaywrightChromium(options(), bothInstalled), 0);
    assert.equal(checkPlaywrightChromium(options({ skipPlaywrightChromium: true }), dependencies()), 0);
    t.mock.restoreAll();
    assert.deepEqual(lines, [
        "missing Playwright Chromium; run the AutoDev installer\n",
        "missing Playwright MCP Chromium; run the AutoDev installer\n",
        `ok Playwright Chromium (${PLAYWRIGHT_CORE_CHROMIUM})\n`,
        `ok Playwright MCP Chromium (${PLAYWRIGHT_MCP_CHROMIUM})\n`,
        "skipping Playwright Chromium check (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)\n"
    ]);
});
