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

import { autodevHome } from "@simulatorlife/autodev-data";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { parseCliVersion } from "@simulatorlife/autodev-runtime/shared/cli-version";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    COCOINDEX_PROJECT_DIRECTORY,
    cocoIndexEnvironmentDirectory,
    GITHUB_MCP_RELEASE,
    managedPythonEnvironment,
    pinnedCocoIndexVersion,
    type PinnedRelease,
    type PinnedReleaseAsset,
    pinnedReleaseInstallPath,
    resolveAgyBinary,
    resolveCocoIndexBinary,
    resolveCommandOnPath,
    resolvePinnedReleaseBinary,
    resolvePlaywrightChromium,
    resolvePlaywrightMcpChromium,
    resolveRuntimePackageBin,
    UV_RELEASE
} from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

export interface DependencyOptions {
    readonly skipCocoIndex: boolean;
    readonly skipAntigravity: boolean;
    readonly skipGitHubMcp: boolean;
    readonly skipPlaywrightChromium: boolean;
}

export interface PlaywrightBrowserDependency {
    readonly name: string;
    readonly executable: () => string | null;
    readonly cli: () => string;
    readonly installArguments: readonly string[];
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
    readonly playwrightBrowsers: readonly PlaywrightBrowserDependency[];
}

const AGY_INSTALLER_URL = "https://antigravity.google/cli/install.sh";
const AGY_INSTALL_TIMEOUT_MS = 180_000;
const AGY_DOWNLOAD_TIMEOUT_MS = 60_000;
const RELEASE_DOWNLOAD_TIMEOUT_MS = 300_000;
const COCOINDEX_SYNC_TIMEOUT_MS = 1_800_000;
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
        playwrightBrowsers: [
            {
                name: "Playwright Chromium",
                executable: resolvePlaywrightChromium,
                cli: () => resolveRuntimePackageBin("playwright-core", "playwright-core"),
                installArguments: ["install", "chromium"]
            },
            {
                name: "Playwright MCP Chromium",
                executable: resolvePlaywrightMcpChromium,
                cli: () => resolveRuntimePackageBin("@playwright/mcp", "playwright-mcp"),
                installArguments: ["install-browser", "chromium"]
            }
        ]
    };
}

export function resolveDependencyOptions(environment: NodeJS.ProcessEnv = process.env): DependencyOptions {
    return {
        skipCocoIndex: environment.AUTODEV_SKIP_COCOINDEX_INSTALL === "1",
        skipAntigravity: environment.AUTODEV_SKIP_AGY_INSTALL === "1",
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

/**
The version the resolved `ccc` reports (`ccc version`), or null when it does
not run or reports none.
*/
function cocoIndexVersion(binary: string, dependencies: DependencyDependencies): string | null {
    return parseCliVersion(dependencies.capture(binary, ["version"]) ?? "");
}

/**
The environment `uv` provisions CocoIndex Code with. Every location is
AutoDev-owned -- the managed CPython (see `managedPythonEnvironment`), the
package cache under `cache/uv` -- so the result depends only on the pinned uv
and the committed lock.
*/
function cocoIndexSyncEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
        ...managedPythonEnvironment(environment),
        UV_PROJECT_ENVIRONMENT: cocoIndexEnvironmentDirectory(environment),
        UV_CACHE_DIR: path.join(autodevHome(environment), "cache", "uv"),
        VIRTUAL_ENV: ""
    };
}

/**
Install CocoIndex Code from the Runtime's hash-locked project, or repair it.

The pinned `uv` syncs `runtime/src/shared/cocoindex-code` (`uv sync --frozen
--no-build`) into the lock-digest environment under
`$AUTODEV_HOME/tools/cocoindex-code/` on a uv-managed CPython: every package is
verified against its locked hash, nothing is compiled, and no host Python,
pipx or Homebrew is involved. The sync runs on every install: it is a quick
no-op for an intact environment and restores missing or mismatched packages,
and when `ccc` still does not report the pinned release every package is
reinstalled from the lock. Environments of earlier locks are removed afterwards. An `AUTODEV_COCOINDEX_BIN` override is
operator-owned: it must run, and it is never installed over.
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
    if (environment.AUTODEV_COCOINDEX_BIN?.trim()) {
        const override = resolveCocoIndexBinary(environment)!;
        const overrideVersion = cocoIndexVersion(override, dependencies);
        if (!overrideVersion) fail(`CocoIndex Code override is not runnable: ${override}`);
        writeErrorLine(`ok CocoIndex Code ${overrideVersion} (${override}; operator override)`);
        return 0;
    }
    const uv = resolvePinnedReleaseBinary(UV_RELEASE, environment);
    if (!uv) fail("CocoIndex Code installation requires uv; install it first (the AutoDev installer does)");
    const version = pinnedCocoIndexVersion();
    const sync = (extra: readonly string[]): void => {
        if (
            dependencies.run(
                uv,
                [
                    "sync",
                    "--frozen",
                    "--no-build",
                    "--no-dev",
                    "--no-install-project",
                    "--no-progress",
                    ...extra,
                    "--project",
                    COCOINDEX_PROJECT_DIRECTORY
                ],
                cocoIndexSyncEnvironment(environment),
                COCOINDEX_SYNC_TIMEOUT_MS
            ) !== 0
        )
            fail("CocoIndex Code environment sync failed");
    };
    const verified = (): { readonly binary: string | null; readonly version: string | null } => {
        const binary = resolveCocoIndexBinary(environment);
        return { binary, version: binary ? cocoIndexVersion(binary, dependencies) : null };
    };
    writeErrorLine(`syncing CocoIndex Code ${version} from its hash-locked environment`);
    sync([]);
    let installed = verified();
    if (installed.version !== version) {
        // A sync restores missing or mismatched packages from their metadata but
        // not files damaged inside an installed package; reinstalling every
        // package from the lock rebuilds those.
        writeErrorLine(`rebuilding the CocoIndex Code environment (ccc reported ${installed.version ?? "nothing"})`);
        sync(["--reinstall"]);
        installed = verified();
    }
    const installedVersion = installed.version;
    if (installedVersion !== version || !installed.binary)
        fail(`CocoIndex Code installation did not produce ccc ${version} (found ${installedVersion ?? "none"})`);
    const current = path.basename(cocoIndexEnvironmentDirectory(environment));
    const environments = path.dirname(cocoIndexEnvironmentDirectory(environment));
    for (const entry of readdirSync(environments)) {
        if (entry !== current) rmSync(path.join(environments, entry), { recursive: true, force: true });
    }
    writeErrorLine(`ok CocoIndex Code ${installedVersion} (${installed.binary})`);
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
Google distributes agy outside pnpm and publishes no exact-version install,
so AutoDev keeps it on the newest release: an existing installation is updated
through the vendor's own updater on every install (a no-op when current), and a
missing or unreadable one is bootstrapped from the official HTTPS installer.
An explicit override is operator-owned and is never installed over or updated.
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
    const version = agyVersion(binary, resolvedDependencies, environment);
    if (environment.AGY_CLI_PATH?.trim()) {
        if (!version) fail(`Antigravity CLI override is not runnable: ${binary}`);
        writeErrorLine(`ok Antigravity CLI ${version} (${binary}; operator override)`);
        return 0;
    }
    if (version) {
        writeErrorLine(`updating Antigravity CLI ${version} to the newest release`);
        if (resolvedDependencies.run(binary, ["update"], { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, AGY_INSTALL_TIMEOUT_MS) !== 0)
            fail("Antigravity CLI update failed");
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

/**
The pinned archive of `release` for one platform, or a failure naming the
platforms it publishes.
*/
export function pinnedReleaseAsset(release: PinnedRelease, platform: NodeJS.Platform, arch: NodeJS.Architecture): PinnedReleaseAsset {
    const asset = release.assets[`${platform}-${arch}`];
    if (!asset)
        fail(
            `${release.tool} ${release.version} publishes no archive for ${platform}-${arch} (available: ${Object.keys(release.assets).join(", ")})`
        );
    return asset;
}

/**
Install one executable from its publisher's pinned GitHub release.

The archive is downloaded over HTTPS, its SHA-256 digest must equal the pinned
one, and only then is the executable extracted and published by one rename
into `$AUTODEV_HOME/tools/<tool>/<version>/`; other versions AutoDev installed
earlier are removed. Copies on PATH or in a package manager's prefix are never
adopted. The release's operator override is used as given and never installed
over.
*/
export async function installPinnedRelease(
    release: PinnedRelease,
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env
): Promise<number> {
    const existing = resolvePinnedReleaseBinary(release, environment);
    if (existing) {
        writeErrorLine(`ok ${release.tool} (${existing})`);
        return 0;
    }
    const asset = pinnedReleaseAsset(release, dependencies.platform, dependencies.arch);
    const tar = dependencies.commandPath("tar");
    if (!tar) fail(`${release.tool} installation requires tar`);
    const target = pinnedReleaseInstallPath(release, environment, dependencies.platform);
    const directory = mkdtempSync(path.join(tmpdir(), `autodev-${release.tool}-`));
    try {
        const archive = path.join(directory, asset.name);
        writeErrorLine(`installing ${release.tool} ${release.version} from its official release (${asset.name})`);
        try {
            await dependencies.download(
                `https://github.com/${release.repository}/releases/download/${release.tagPrefix}${release.version}/${asset.name}`,
                archive,
                RELEASE_DOWNLOAD_TIMEOUT_MS
            );
        } catch (error) {
            fail(`${release.tool} download failed: ${errorMessage(error)}`);
        }
        const digest = existsSync(archive) ? createHash("sha256").update(readFileSync(archive)).digest("hex") : "missing";
        if (digest !== asset.sha256) fail(`${release.tool} archive digest mismatch for ${asset.name}: expected ${asset.sha256}, got ${digest}`);
        const extracted = path.join(directory, "extracted");
        mkdirSync(extracted);
        if (dependencies.run(tar, ["-xf", archive, "-C", extracted], environment) !== 0) fail(`${release.tool} archive extraction failed`);
        const binary = path.join(extracted, asset.directory ?? "", path.basename(target));
        if (!dependencies.fileExists(binary)) fail(`${release.tool} archive ${asset.name} holds no ${path.basename(target)}`);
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
    const installed = resolvePinnedReleaseBinary(release, environment);
    if (installed !== target) fail(`${release.tool} installation did not produce a runnable ${path.basename(target)}`);
    writeErrorLine(`ok ${release.tool} ${release.version} (${installed})`);
    return 0;
}

/**
Report whether `release` resolves to a runnable executable.
*/
function checkPinnedRelease(release: PinnedRelease, environment: NodeJS.ProcessEnv): number {
    let binary: string | null;
    try {
        binary = resolvePinnedReleaseBinary(release, environment);
    } catch (error) {
        writeLine(errorMessage(error));
        return 1;
    }
    if (!binary) {
        writeLine(`missing ${release.tool} ${release.version}; run the AutoDev installer`);
        return 1;
    }
    writeLine(`ok ${release.tool} (${binary})`);
    return 0;
}

export function installGitHubMcpServer(
    options = resolveDependencyOptions(),
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env,
    release: PinnedRelease = GITHUB_MCP_RELEASE
): Promise<number> {
    if (options.skipGitHubMcp) {
        writeErrorLine("skipping GitHub MCP server installation (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)");
        return Promise.resolve(0);
    }
    return installPinnedRelease(release, dependencies, environment);
}

/**
Install the pinned uv every hash-locked Python environment is provisioned with.
*/
export function installUv(dependencies = defaultDependencies(), environment: NodeJS.ProcessEnv = process.env): Promise<number> {
    return installPinnedRelease(UV_RELEASE, dependencies, environment);
}

export function checkUv(environment: NodeJS.ProcessEnv = process.env): number {
    return checkPinnedRelease(UV_RELEASE, environment);
}

export function checkGitHubMcpServer(options = resolveDependencyOptions(), environment: NodeJS.ProcessEnv = process.env): number {
    if (options.skipGitHubMcp) {
        writeLine("skipping GitHub MCP server check (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)");
        return 0;
    }
    return checkPinnedRelease(GITHUB_MCP_RELEASE, environment);
}

/**
Install every Chromium revision the pinned Playwright packages launch. Each
package uses its own CLI to provision its matching build into Playwright's
managed browser cache; an installed revision is adopted without a download.
*/
export function installPlaywrightChromium(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipPlaywrightChromium) {
        writeErrorLine("skipping Playwright Chromium installation (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)");
        return 0;
    }
    for (const browser of dependencies.playwrightBrowsers) {
        const existing = browser.executable();
        if (existing) {
            writeErrorLine(`ok ${browser.name} (${existing})`);
            continue;
        }
        writeErrorLine(`installing ${browser.name} from its pinned package`);
        if (dependencies.run(process.execPath, [browser.cli(), ...browser.installArguments], undefined, PLAYWRIGHT_CHROMIUM_INSTALL_TIMEOUT_MS) !== 0)
            fail(`${browser.name} installation failed`);
        const installed = browser.executable();
        if (!installed) fail(`${browser.name} installation did not produce the revision its package launches`);
        writeErrorLine(`ok ${browser.name} (${installed})`);
    }
    return 0;
}

export function checkPlaywrightChromium(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipPlaywrightChromium) {
        writeLine("skipping Playwright Chromium check (AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1)");
        return 0;
    }
    let isAvailable = true;
    for (const browser of dependencies.playwrightBrowsers) {
        const executable = browser.executable();
        if (executable) {
            writeLine(`ok ${browser.name} (${executable})`);
        } else {
            writeLine(`missing ${browser.name}; run the AutoDev installer`);
            isAvailable = false;
        }
    }
    return isAvailable ? 0 : 1;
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
    // has to run the tool.
    const existing = resolveCocoIndexBinary(environment);
    if (!existing) {
        writeLine("missing CocoIndex Code environment (run the installer without AUTODEV_SKIP_COCOINDEX_INSTALL)");
        return 1;
    }
    const version = cocoIndexVersion(existing, dependencies);
    const expected = pinnedCocoIndexVersion();
    if (environment.AUTODEV_COCOINDEX_BIN ? !version : version !== expected) {
        writeLine(
            `drifted CocoIndex Code at ${existing}: found ${version ?? "an unreadable version"}, expected ${expected}; run the AutoDev installer`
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
because the binary comes with the Runtime's own dependencies. The engine is
loaded only here: every command and MCP server imports this module, and the
engine is several hundred files.
*/
export async function checkCodeGraphEngine(): Promise<number> {
    const { getNativeTreeSitterLoadError, isNativeTreeSitterAvailable } = await import("@lzehrung/codegraph-core");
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
    "install-uv": () => installUv(),
    "check-uv": () => checkUv(),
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
