import { createHash } from "node:crypto";
import {
    accessSync,
    chmodSync,
    constants as fsConstants,
    copyFileSync,
    createWriteStream,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { getNativeTreeSitterLoadError, isNativeTreeSitterAvailable } from "@lzehrung/codegraph-core";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { parseCliVersion } from "@simulatorlife/autodev-runtime/shared/cli-version";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    GITHUB_MCP_RELEASE,
    githubMcpInstallPath,
    resolveAgyBinary,
    resolveCocoIndexBinary,
    resolveCommandOnPath,
    resolveGitHubMcpBinary,
    resolvePlaywrightChromium,
    resolveRuntimePackageBin
} from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

export interface DependencyOptions {
    /**
  The exact CocoIndex Code release, installed with pipx as
  `cocoindex-code[full]==<version>` and required of the resolved `ccc`.
  */
    readonly cocoindexVersion: string;
    readonly skipCocoIndex: boolean;
    readonly skipPipx: boolean;
    readonly skipAntigravity: boolean;
    readonly updateAntigravity: boolean;
    readonly skipGitHubMcp: boolean;
    readonly skipPlaywrightChromium: boolean;
}

export interface DependencyDependencies {
    readonly commandPath: (command: string) => string | null;
    readonly capture: (command: string, arguments_: readonly string[], environment?: NodeJS.ProcessEnv) => string | null;
    readonly run: (command: string, arguments_: readonly string[], environment?: NodeJS.ProcessEnv, timeoutMs?: number) => number;
    readonly fileExists: (filePath: string) => boolean;
    /**
  Download one HTTPS resource to `file`, rejecting on failure.
  */
    readonly download: (url: string, file: string, timeoutMs: number) => Promise<void>;
    readonly platform: NodeJS.Platform;
    readonly arch: NodeJS.Architecture;
    /**
  The installed Chromium the pinned `playwright-core` launches, or null.
  */
    readonly playwrightChromium: () => string | null;
    /**
  The pinned `playwright-core` CLI, which installs the browser revision that
  same package launches.
  */
    readonly playwrightCli: () => string;
}

const DEFAULT_COCOINDEX_VERSION = "0.2.41";
const AGY_INSTALLER_URL = "https://antigravity.google/cli/install.sh";
const AGY_INSTALL_TIMEOUT_MS = 180_000;
const AGY_DOWNLOAD_TIMEOUT_MS = 60_000;
const GITHUB_MCP_DOWNLOAD_TIMEOUT_MS = 300_000;
const PLAYWRIGHT_CHROMIUM_INSTALL_TIMEOUT_MS = 600_000;
function defaultDependencies(): DependencyDependencies {
    return {
        commandPath: (command) => resolveCommandOnPath(command),
        capture: (command, arguments_, environment) => {
            const result = runCommandSync(command, arguments_, {
                stdio: ["ignore", "pipe", "ignore"],
                env: { ...process.env, ...environment },
                timeoutMs: 15_000
            });
            return result.status === 0 ? result.stdout.trim() : null;
        },
        run: (command, arguments_, environment, timeoutMs) =>
            runCommandSync(command, arguments_, {
                env: { ...process.env, ...environment },
                stdio: "inherit",
                timeoutMs
            }).status ?? 1,
        fileExists: (filePath) => {
            try {
                accessSync(filePath, fsConstants.X_OK);
                return statSync(filePath).isFile();
            } catch {
                return false;
            }
        },
        download: downloadHttps,
        platform: process.platform,
        arch: process.arch,
        playwrightChromium: resolvePlaywrightChromium,
        playwrightCli: () => resolveRuntimePackageBin("playwright-core", "playwright-core")
    };
}

export function resolveDependencyOptions(environment: NodeJS.ProcessEnv = process.env): DependencyOptions {
    return {
        cocoindexVersion: DEFAULT_COCOINDEX_VERSION,
        skipCocoIndex: environment.AUTODEV_SKIP_COCOINDEX_INSTALL === "1",
        skipPipx: environment.AUTODEV_SKIP_PIPX_INSTALL === "1",
        skipAntigravity: environment.AUTODEV_SKIP_AGY_INSTALL === "1",
        updateAntigravity: environment.AUTODEV_UPDATE_AGY === "1",
        skipGitHubMcp: environment.AUTODEV_SKIP_GITHUB_MCP_INSTALL === "1",
        skipPlaywrightChromium: environment.AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL === "1"
    };
}

function fail(message: string): never {
    throw new Error(message);
}

/**
Use the native Homebrew architecture even when AutoDev runs under Rosetta.
*/
export function homebrewInvocation(
    brew: string,
    arguments_: readonly string[],
    dependencies: Pick<DependencyDependencies, "platform" | "capture"> = defaultDependencies()
): { command: string; args: string[] } {
    const isTranslated =
        dependencies.platform === "darwin" &&
        dependencies.capture("sysctl", ["-n", "sysctl.proc_translated"]) === "1" &&
        dependencies.capture("sysctl", ["-n", "hw.optional.arm64"]) === "1";
    if (isTranslated) {
        writeErrorLine("running Homebrew natively (this process is translated under Rosetta)");
        return { command: "arch", args: ["-arm64", "brew", ...arguments_] };
    }
    return { command: brew, args: [...arguments_] };
}

function ensurePipx(options: DependencyOptions, dependencies: DependencyDependencies): string {
    const existing = dependencies.commandPath("pipx");
    if (existing) {
        writeErrorLine(`ok pipx (${existing})`);
        return existing;
    }
    if (options.skipPipx) fail("pipx installation is disabled (AUTODEV_SKIP_PIPX_INSTALL=1)");

    const brew = dependencies.commandPath("brew");
    let userPipx: string | null = null;
    if (brew) {
        const { command, args } = homebrewInvocation(brew, ["install", "pipx"], dependencies);
        writeErrorLine("installing pipx with Homebrew");
        dependencies.run(command, args);
    } else {
        const python = dependencies.commandPath("python3");
        if (!python) fail("cannot install pipx automatically: python3 is unavailable");
        writeErrorLine("installing pipx with pip --user");
        if (dependencies.run(python, ["-m", "pip", "install", "--user", "pipx"]) !== 0) {
            fail("could not install pipx with pip --user; the Python environment may be externally managed (PEP 668)");
        }
        const userBase = dependencies.capture(python, ["-m", "site", "--user-base"]);
        userPipx = userBase ? path.join(userBase, "bin", "pipx") : null;
    }

    const refreshed =
        dependencies.commandPath("pipx") ??
        (userPipx && dependencies.fileExists(userPipx) ? userPipx : null) ??
        ["/opt/homebrew/bin/pipx", "/usr/local/bin/pipx"].find((filePath) => dependencies.fileExists(filePath));
    if (!refreshed) fail("pipx installation did not put pipx on PATH");
    dependencies.run(refreshed, ["ensurepath"]);
    writeErrorLine(`ok pipx installed (${refreshed})`);
    return refreshed;
}

function nativeBuildEnvironment(dependencies: DependencyDependencies): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    if (!process.env.SDKROOT && dependencies.platform === "darwin") {
        const sdk = dependencies.capture("xcrun", ["--show-sdk-path"]);
        if (sdk && existsSync(path.join(sdk, "usr", "include"))) {
            writeErrorLine(`using macOS SDK at ${sdk} for native dependency builds`);
            environment.SDKROOT = sdk;
        }
    }
    if (!process.env.CC && dependencies.platform === "darwin" && dependencies.fileExists("/usr/bin/clang")) {
        const clangOnPath = dependencies.commandPath("clang");
        const clangOnPathVersion = clangOnPath ? (dependencies.capture(clangOnPath, ["--version"]) ?? "") : "";
        if (!clangOnPathVersion.includes("Apple clang")) {
            writeErrorLine("using /usr/bin/clang for native builds (the clang on PATH is not Apple clang)");
            environment.CC = "/usr/bin/clang";
            environment.CXX = "/usr/bin/clang++";
        }
    }
    return environment;
}

/**
The version the resolved `ccc` reports (`ccc version`), or null when it does
not run or reports none.
*/
function cocoIndexVersion(binary: string, dependencies: DependencyDependencies): string | null {
    return parseCliVersion(dependencies.capture(binary, ["version"]) ?? "");
}

/**
Install the pinned CocoIndex Code release, or reconcile an installed `ccc`
whose version differs from it.

`ccc` is resolved the way the MCP launcher resolves it. An
`AUTODEV_COCOINDEX_BIN` override is operator-owned: it must run, and it is
never installed over. Otherwise a missing or differently versioned `ccc` is
(re)installed with pipx at the exact version and verified afterwards.
*/
export function installCocoIndex(
    options = resolveDependencyOptions(),
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env
): number {
    if (options.skipCocoIndex) {
        writeErrorLine("skipping CocoIndex Code installation (AUTODEV_SKIP_COCOINDEX_INSTALL=1)");
        return 0;
    }
    const existing = resolveCocoIndexBinary(environment);
    const existingVersion = existing ? cocoIndexVersion(existing, dependencies) : null;
    if (existing && environment.AUTODEV_COCOINDEX_BIN) {
        if (!existingVersion) fail(`CocoIndex Code override is not runnable: ${existing}`);
        writeErrorLine(`ok CocoIndex Code ${existingVersion} (${existing}; operator override)`);
        return 0;
    }
    if (existing && existingVersion === options.cocoindexVersion) {
        writeErrorLine(`ok CocoIndex Code ${existingVersion} (${existing})`);
        return 0;
    }
    const pipx = ensurePipx(options, dependencies);
    const packageSpec = `cocoindex-code[full]==${options.cocoindexVersion}`;
    if (existing)
        writeErrorLine(
            `reinstalling CocoIndex Code ${options.cocoindexVersion} with pipx (found ${existingVersion ?? "an unreadable version"} at ${existing})`
        );
    else writeErrorLine(`installing CocoIndex Code with pipx (${packageSpec})`);
    if (dependencies.run(pipx, ["install", ...(existing ? ["--force"] : []), packageSpec], nativeBuildEnvironment(dependencies)) !== 0)
        fail("CocoIndex Code installation failed");
    const installed = resolveCocoIndexBinary(environment);
    const installedVersion = installed ? cocoIndexVersion(installed, dependencies) : null;
    if (!installed || installedVersion !== options.cocoindexVersion)
        fail(`CocoIndex Code installation did not produce ccc ${options.cocoindexVersion} (found ${installedVersion ?? "none"})`);
    writeErrorLine(`ok CocoIndex Code ${installedVersion} (${installed})`);
    return 0;
}

interface AgyVersionCacheEntry {
    readonly realpath: string;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly version: string;
}

function agyVersionCachePath(environment: NodeJS.ProcessEnv): string {
    const home = environment.HOME?.trim() || homedir();
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    return path.join(codexHome, ".agy-version-cache.json");
}

function readCachedAgyVersion(binary: string, environment: NodeJS.ProcessEnv): string | null {
    try {
        const resolved = realpathSync(binary);
        const stat = statSync(resolved);
        const raw = readFileSync(agyVersionCachePath(environment), "utf8");
        const parsed = JSON.parse(raw) as Partial<AgyVersionCacheEntry>;
        if (
            parsed.realpath === resolved &&
            parsed.ino === stat.ino &&
            parsed.size === stat.size &&
            parsed.mtimeMs === stat.mtimeMs &&
            typeof parsed.version === "string" &&
            parsed.version.length > 0
        ) {
            return parsed.version;
        }
    } catch {
        // Cache miss or unreadable cache is non-fatal.
    }
    return null;
}

function writeCachedAgyVersion(binary: string, version: string, environment: NodeJS.ProcessEnv): void {
    try {
        const resolved = realpathSync(binary);
        const stat = statSync(resolved);
        const entry: AgyVersionCacheEntry = {
            realpath: resolved,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            version
        };
        atomicWriteSync(agyVersionCachePath(environment), `${JSON.stringify(entry)}\n`, { mode: 0o600, skipUnchanged: true });
    } catch {
        // Cache persistence failure is non-fatal.
    }
}

/**
Probe the resolved native executable without starting its background updater.
*/
function agyVersion(
    binary: string,
    dependencies: DependencyDependencies,
    environment: NodeJS.ProcessEnv,
    shouldReadCache = false,
    shouldWriteCache = shouldReadCache
): string | null {
    if (!dependencies.fileExists(binary)) return null;
    if (shouldReadCache) {
        const cached = readCachedAgyVersion(binary, environment);
        if (cached) return cached;
    }
    const parsed = parseCliVersion(
        dependencies.capture(binary, ["--version"], {
            ...environment,
            AGY_CLI_DISABLE_AUTO_UPDATE: "true"
        }) ?? ""
    );
    if (shouldWriteCache && parsed) writeCachedAgyVersion(binary, parsed, environment);
    return parsed;
}

const MAX_DOWNLOAD_REDIRECTS = 10;

/**
Download one HTTPS resource to `file` with Node's built-in `fetch`, following
at most {@link MAX_DOWNLOAD_REDIRECTS} redirects and refusing any hop that is
not HTTPS. The whole transfer shares one deadline. No external downloader is
needed, so minimal hosts without curl install the same way.
*/
export async function downloadHttps(url: string, file: string, timeoutMs: number): Promise<void> {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = new URL(url);
    let response: Response | undefined;
    for (let hop = 0; !response && hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
        if (current.protocol !== "https:") throw new Error(`refusing a non-HTTPS download location (${current.protocol}//${current.host})`);
        // eslint-disable-next-line no-await-in-loop -- each redirect hop depends on the previous response, so hops cannot run concurrently.
        const reply = await fetch(current, { redirect: "manual", signal });
        const location = reply.headers.get("location");
        if (location && reply.status >= 300 && reply.status < 400) {
            // eslint-disable-next-line no-await-in-loop -- the redirect body is released before the next hop starts.
            await reply.body?.cancel();
            current = new URL(location, current);
        } else {
            response = reply;
        }
    }
    if (!response) throw new Error(`more than ${MAX_DOWNLOAD_REDIRECTS} redirects`);
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status} from ${current.host}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { mode: 0o600 }), { signal });
}

/**
Bootstrap the Antigravity CLI from Google's official HTTPS installer.
*/
async function installAntigravityFromInstaller(resolvedDependencies: DependencyDependencies, environment: NodeJS.ProcessEnv): Promise<void> {
    if (resolvedDependencies.platform !== "darwin" && resolvedDependencies.platform !== "linux")
        fail("automatic Antigravity CLI installation supports macOS and Linux");
    const bash = resolvedDependencies.commandPath("bash");
    if (!bash) fail("Antigravity CLI installation requires bash");
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-agy-install-"));
    try {
        const script = path.join(directory, "install.sh");
        writeErrorLine("installing Antigravity CLI from Google's official installer");
        try {
            await resolvedDependencies.download(AGY_INSTALLER_URL, script, AGY_DOWNLOAD_TIMEOUT_MS);
        } catch (error) {
            fail(`Antigravity CLI installer download failed: ${errorMessage(error)}`);
        }
        if (resolvedDependencies.run(bash, [script], environment, AGY_INSTALL_TIMEOUT_MS) !== 0) fail("Antigravity CLI installation failed");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

/**
Google distributes agy outside pnpm. Adopt the existing vendor installation
or bootstrap it from the official HTTPS installer. An explicit override is
operator-owned and is never installed over or upgraded by AutoDev.
*/
export async function installAntigravity(
    options = resolveDependencyOptions(),
    dependencies?: DependencyDependencies,
    environment: NodeJS.ProcessEnv = process.env
): Promise<number> {
    if (options.skipAntigravity) {
        writeErrorLine("skipping Antigravity CLI installation (AUTODEV_SKIP_AGY_INSTALL=1)");
        return 0;
    }
    const shouldUseCache = dependencies === undefined;
    const resolvedDependencies = dependencies ?? defaultDependencies();
    const binary = resolveAgyBinary(environment);
    const version = agyVersion(binary, resolvedDependencies, environment, shouldUseCache && !options.updateAntigravity, shouldUseCache);
    if (environment.AGY_CLI_PATH?.trim()) {
        if (!version) fail(`Antigravity CLI override is not runnable: ${binary}`);
        writeErrorLine(`ok Antigravity CLI ${version} (${binary}; operator override)`);
        return 0;
    }
    if (version && !options.updateAntigravity) {
        writeErrorLine(`ok Antigravity CLI ${version} (${binary})`);
        return 0;
    }
    if (version) {
        writeErrorLine(`updating Antigravity CLI (${version})`);
        if (resolvedDependencies.run(binary, ["update"], environment, AGY_INSTALL_TIMEOUT_MS) !== 0) fail("Antigravity CLI update failed");
    } else {
        await installAntigravityFromInstaller(resolvedDependencies, environment);
    }
    const installed = agyVersion(binary, resolvedDependencies, environment, false, shouldUseCache);
    if (!installed) fail(`Antigravity CLI installation did not produce a runnable executable: ${binary}`);
    writeErrorLine(`ok Antigravity CLI ${installed} (${binary})`);
    return 0;
}

export function checkAntigravity(
    options = resolveDependencyOptions(),
    dependencies?: DependencyDependencies,
    environment: NodeJS.ProcessEnv = process.env
): number {
    if (options.skipAntigravity) {
        writeLine("skipping Antigravity CLI check (AUTODEV_SKIP_AGY_INSTALL=1)");
        return 0;
    }
    const shouldUseCache = dependencies === undefined;
    const resolvedDependencies = dependencies ?? defaultDependencies();
    const binary = resolveAgyBinary(environment);
    const version = agyVersion(binary, resolvedDependencies, environment, shouldUseCache);
    if (!version) {
        writeLine(`missing or unreadable Antigravity CLI at ${binary}; run the AutoDev installer`);
        return 1;
    }
    writeLine(`ok Antigravity CLI ${version} (${binary})`);
    return 0;
}

export interface GitHubMcpRelease {
    readonly version: string;
    readonly assets: Readonly<Record<string, { readonly name: string; readonly sha256: string }>>;
}

/**
The pinned release archive for one platform, or a failure naming the
platforms the release publishes.
*/
export function githubMcpReleaseAsset(
    platform: NodeJS.Platform,
    arch: NodeJS.Architecture,
    release: GitHubMcpRelease = GITHUB_MCP_RELEASE
): { readonly name: string; readonly sha256: string } {
    const asset = release.assets[`${platform}-${arch}`];
    if (!asset)
        fail(
            `GitHub MCP server ${release.version} publishes no archive for ${platform}-${arch} (available: ${Object.keys(release.assets).join(", ")})`
        );
    return asset;
}

/**
Install GitHub's official `github-mcp-server` from its pinned release.

The archive comes from the `github/github-mcp-server` release over HTTPS, its
SHA-256 digest must equal the one pinned in {@link GITHUB_MCP_RELEASE}, and
only then is the binary extracted and published by one rename into the
versioned directory of AutoDev's home. Copies on PATH or in a package
manager's prefix are not adopted, and other release directories AutoDev
installed earlier are removed. An `AUTODEV_GITHUB_MCP_BIN` override is
operator-owned: it is used as given and never installed over.
*/
export async function installGitHubMcpServer(
    options = resolveDependencyOptions(),
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env,
    release: GitHubMcpRelease = GITHUB_MCP_RELEASE
): Promise<number> {
    if (options.skipGitHubMcp) {
        writeErrorLine("skipping GitHub MCP server installation (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)");
        return 0;
    }
    const existing = resolveGitHubMcpBinary(environment, release.version);
    if (existing) {
        writeErrorLine(`ok GitHub MCP server (${existing})`);
        return 0;
    }
    const asset = githubMcpReleaseAsset(dependencies.platform, dependencies.arch, release);
    const tar = dependencies.commandPath("tar");
    if (!tar) fail("GitHub MCP server installation requires tar");
    const target = githubMcpInstallPath(environment, dependencies.platform, release.version);
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-github-mcp-"));
    try {
        const archive = path.join(directory, asset.name);
        writeErrorLine(`installing GitHub MCP server ${release.version} from its official release (${asset.name})`);
        try {
            await dependencies.download(
                `https://github.com/github/github-mcp-server/releases/download/v${release.version}/${asset.name}`,
                archive,
                GITHUB_MCP_DOWNLOAD_TIMEOUT_MS
            );
        } catch (error) {
            fail(`GitHub MCP server download failed: ${errorMessage(error)}`);
        }
        const digest = existsSync(archive) ? createHash("sha256").update(readFileSync(archive)).digest("hex") : "missing";
        if (digest !== asset.sha256) fail(`GitHub MCP server archive digest mismatch for ${asset.name}: expected ${asset.sha256}, got ${digest}`);
        const extracted = path.join(directory, "extracted");
        mkdirSync(extracted);
        if (dependencies.run(tar, ["-xf", archive, "-C", extracted], environment) !== 0) fail("GitHub MCP server archive extraction failed");
        const binary = path.join(extracted, path.basename(target));
        if (!dependencies.fileExists(binary)) fail(`GitHub MCP server archive ${asset.name} holds no ${path.basename(target)}`);
        const versionDirectory = path.dirname(target);
        mkdirSync(versionDirectory, { recursive: true, mode: 0o755 });
        const staging = path.join(versionDirectory, `.staging-${process.pid}-${path.basename(directory)}`);
        copyFileSync(binary, staging);
        chmodSync(staging, 0o755);
        renameSync(staging, target);
        const releasesDirectory = path.dirname(versionDirectory);
        for (const entry of readdirSync(releasesDirectory)) {
            if (entry !== release.version) rmSync(path.join(releasesDirectory, entry), { recursive: true, force: true });
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
    const installed = resolveGitHubMcpBinary(environment, release.version);
    if (installed !== target) fail("GitHub MCP server installation did not produce a runnable github-mcp-server");
    writeErrorLine(`ok GitHub MCP server ${release.version} (${installed})`);
    return 0;
}

export function checkGitHubMcpServer(options = resolveDependencyOptions(), environment: NodeJS.ProcessEnv = process.env): number {
    if (options.skipGitHubMcp) {
        writeLine("skipping GitHub MCP server check (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)");
        return 0;
    }
    let binary: string | null;
    try {
        binary = resolveGitHubMcpBinary(environment);
    } catch (error) {
        writeLine(errorMessage(error));
        return 1;
    }
    if (!binary) {
        writeLine("missing GitHub MCP server (github-mcp-server); run the AutoDev installer");
        return 1;
    }
    writeLine(`ok GitHub MCP server (${binary})`);
    return 0;
}

/**
Install the Chromium revision the pinned `playwright-core` launches. Visual
playtesting drives it, and the Console's browser acceptance resolves the same
revision through the same catalog version. The browser is downloaded into
Playwright's own cache rather than declared as a package, because no package
manager installs it; an already-installed revision is adopted without a
download.
*/
export function installPlaywrightChromium(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipPlaywrightChromium) {
        writeErrorLine("skipping Playwright Chromium installation (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)");
        return 0;
    }
    const existing = dependencies.playwrightChromium();
    if (existing) {
        writeErrorLine(`ok Playwright Chromium (${existing})`);
        return 0;
    }
    writeErrorLine("installing Playwright Chromium for the pinned playwright-core");
    if (
        dependencies.run(
            process.execPath,
            [dependencies.playwrightCli(), "install", "chromium"],
            undefined,
            PLAYWRIGHT_CHROMIUM_INSTALL_TIMEOUT_MS
        ) !== 0
    )
        fail("Playwright Chromium installation failed");
    const installed = dependencies.playwrightChromium();
    if (!installed) fail("Playwright Chromium installation did not produce the revision playwright-core launches");
    writeErrorLine(`ok Playwright Chromium (${installed})`);
    return 0;
}

export function checkPlaywrightChromium(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipPlaywrightChromium) {
        writeLine("skipping Playwright Chromium check (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)");
        return 0;
    }
    const executable = dependencies.playwrightChromium();
    if (!executable) {
        writeLine("missing Playwright Chromium for the pinned playwright-core; run the AutoDev installer");
        return 1;
    }
    writeLine(`ok Playwright Chromium (${executable})`);
    return 0;
}

export function checkCocoIndex(
    options = resolveDependencyOptions(),
    environment: NodeJS.ProcessEnv = process.env,
    dependencies = defaultDependencies()
): number {
    if (options.skipCocoIndex) {
        writeLine("skipping CocoIndex Code executable check (AUTODEV_SKIP_COCOINDEX_INSTALL=1)");
        return 0;
    }
    // The same resolution the MCP launcher uses, because the launcher is what
    // has to run the tool. pipx installs into `~/.local/bin`, which a shell
    // profile puts on PATH and a bare process does not, so a PATH-only lookup
    // reported an installed tool as missing.
    const existing = resolveCocoIndexBinary(environment);
    if (!existing) {
        writeLine("missing CocoIndex Code executable ccc (run the installer without AUTODEV_SKIP_COCOINDEX_INSTALL)");
        return 1;
    }
    const version = cocoIndexVersion(existing, dependencies);
    if (environment.AUTODEV_COCOINDEX_BIN ? !version : version !== options.cocoindexVersion) {
        writeLine(
            `drifted CocoIndex Code at ${existing}: found ${version ?? "an unreadable version"}, expected ${options.cocoindexVersion}; run the AutoDev installer`
        );
        return 1;
    }
    writeLine(`ok CocoIndex Code ${version} (${existing})`);
    return 0;
}

/**
The code graph's parser backend: the prebuilt `@lzehrung/codegraph-native`
binary pnpm installs as a platform optional dependency. A host whose platform
package did not install cannot build a code graph; nothing is installed here
because the binary comes with the Runtime's own dependencies.
*/
export function checkCodeGraphEngine(): number {
    if (isNativeTreeSitterAvailable()) {
        writeLine("ok code graph native parser backend");
        return 0;
    }
    writeLine(
        `missing code graph native parser backend (${getNativeTreeSitterLoadError() ?? "no prebuilt binary for this platform"}); reinstall the Runtime dependencies with pnpm`
    );
    return 1;
}

/**
The script's verbs: each installs or checks one native dependency.
*/
const DEPENDENCY_COMMANDS: Readonly<Record<string, (options: DependencyOptions) => number | Promise<number>>> = {
    "install-antigravity": (options) => installAntigravity(options),
    "check-antigravity": (options) => checkAntigravity(options),
    "install-github-mcp": (options) => installGitHubMcpServer(options),
    "check-github-mcp": (options) => checkGitHubMcpServer(options),
    "install-cocoindex": (options) => installCocoIndex(options),
    "check-cocoindex": (options) => checkCocoIndex(options),
    "check-code-graph": () => checkCodeGraphEngine(),
    "install-playwright-chromium": (options) => installPlaywrightChromium(options),
    "check-playwright-chromium": (options) => checkPlaywrightChromium(options)
};

function cli(argv: string[]): number | Promise<number> {
    const command =
        argv.length === 1 && argv[0] !== undefined && Object.hasOwn(DEPENDENCY_COMMANDS, argv[0]) ? DEPENDENCY_COMMANDS[argv[0]] : undefined;
    if (command === undefined) throw new Error(`usage: dependencies ${Object.keys(DEPENDENCY_COMMANDS).join("|")}`);
    return command(resolveDependencyOptions());
}

function reportDependencyFailure(error: unknown): void {
    writeErrorLine(`dependencies: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(argv: string[]): Promise<void> {
    try {
        process.exitCode = await cli(argv);
    } catch (error) {
        reportDependencyFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint(process.argv.slice(2));
}
