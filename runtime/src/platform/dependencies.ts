import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { parseCliVersion } from "@simulatorlife/autodev-runtime/shared/cli-version";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    resolveAgyBinary,
    resolveCocoIndexBinary,
    resolveCodeGraphContextBinary,
    resolveCommandOnPath,
    resolveGitHubMcpBinary,
    resolvePlaywrightChromium,
    resolveRuntimePackageBin
} from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { resolveCodeGraphContextInstallation } from "./code-graph-package.ts";

export interface DependencyOptions {
    readonly cocoindexPackage: string;
    readonly codegraphcontextPackage: string;
    readonly pythonLanguageServerPackage: string;
    readonly skipCocoIndex: boolean;
    readonly skipCodeGraphContext: boolean;
    readonly skipLanguageServer: boolean;
    readonly codegraphcontextBin?: string | undefined;
    readonly skipPipx: boolean;
    readonly skipAntigravity: boolean;
    readonly updateAntigravity: boolean;
    readonly skipGitHubMcp: boolean;
    readonly skipPlaywrightChromium: boolean;
}

export interface DependencyDependencies {
    readonly commandPath: (command: string) => string | null;
    readonly codeGraphContextBinary: () => string | null;
    readonly capture: (command: string, arguments_: readonly string[], environment?: NodeJS.ProcessEnv) => string | null;
    readonly run: (command: string, arguments_: readonly string[], environment?: NodeJS.ProcessEnv, timeoutMs?: number) => number;
    readonly fileExists: (filePath: string) => boolean;
    readonly platform: NodeJS.Platform;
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

const DEFAULT_COCOINDEX_PACKAGE = "cocoindex-code[full]==0.2.41";
const DEFAULT_CODEGRAPHCONTEXT_PACKAGE = "codegraphcontext==0.6.13";
const DEFAULT_PYTHON_LANGUAGE_SERVER_PACKAGE = "python-lsp-server==1.15.0";
const AGY_INSTALLER_URL = "https://antigravity.google/cli/install.sh";
const AGY_INSTALL_TIMEOUT_MS = 180_000;
const GITHUB_MCP_FORMULA = "github-mcp-server";
const GITHUB_MCP_INSTALL_TIMEOUT_MS = 300_000;
const PLAYWRIGHT_CHROMIUM_INSTALL_TIMEOUT_MS = 600_000;
function defaultDependencies(): DependencyDependencies {
    return {
        commandPath: (command) => resolveCommandOnPath(command),
        codeGraphContextBinary: () => resolveCodeGraphContextBinary(),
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
        platform: process.platform,
        playwrightChromium: resolvePlaywrightChromium,
        playwrightCli: () => resolveRuntimePackageBin("playwright-core", "playwright-core")
    };
}

export function resolveDependencyOptions(environment: NodeJS.ProcessEnv = process.env): DependencyOptions {
    return {
        cocoindexPackage: DEFAULT_COCOINDEX_PACKAGE,
        codegraphcontextPackage: DEFAULT_CODEGRAPHCONTEXT_PACKAGE,
        pythonLanguageServerPackage: DEFAULT_PYTHON_LANGUAGE_SERVER_PACKAGE,
        skipCocoIndex: environment.AUTODEV_SKIP_COCOINDEX_INSTALL === "1",
        skipCodeGraphContext: environment.AUTODEV_SKIP_CODEGRAPHCONTEXT_INSTALL === "1",
        skipLanguageServer: environment.AUTODEV_SKIP_LSP_INSTALL === "1",
        codegraphcontextBin: environment.AUTODEV_CODEGRAPHCONTEXT_BIN,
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

export function installCocoIndex(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipCocoIndex) {
        writeErrorLine("skipping CocoIndex Code installation (AUTODEV_SKIP_COCOINDEX_INSTALL=1)");
        return 0;
    }
    const existing = dependencies.commandPath("ccc");
    if (existing) {
        writeErrorLine(`ok CocoIndex Code executable (${existing})`);
        return 0;
    }
    const pipx = ensurePipx(options, dependencies);
    writeErrorLine(`installing CocoIndex Code with pipx (${options.cocoindexPackage})`);
    return dependencies.run(pipx, ["install", options.cocoindexPackage], nativeBuildEnvironment(dependencies));
}

/**
FalkorDB Lite loads the OpenMP runtime on macOS. Provision the native
library through the same host installer used by local and CI installations.
Custom CodeGraphContext binaries remain the operator's responsibility.
*/
function codeGraphContextInstallEnvironment(binary: string | null, dependencies: DependencyDependencies): NodeJS.ProcessEnv {
    const environment = nativeBuildEnvironment(dependencies);
    if (!binary) return environment;
    const installation = resolveCodeGraphContextInstallation(binary);
    if (!installation || path.basename(installation.venvDirectory) !== "codegraphcontext") return environment;
    const venvsDirectory = path.dirname(installation.venvDirectory);
    if (path.basename(venvsDirectory) !== "venvs") return environment;

    environment.PIPX_HOME = path.dirname(venvsDirectory);
    environment.PIPX_BIN_DIR = path.dirname(binary);
    return environment;
}

function ensureFalkorRuntime(dependencies: DependencyDependencies): number {
    if (dependencies.platform !== "darwin") return 0;
    const brew = dependencies.commandPath("brew");
    if (!brew) {
        writeErrorLine("FalkorDB Lite requires libomp on macOS; ensure it is available if using a non-Homebrew installation.");
        return 0;
    }
    const { command, args } = homebrewInvocation(brew, ["list", "--versions", "libomp"], dependencies);
    if (dependencies.capture(command, args)) return 0;
    const install = homebrewInvocation(brew, ["install", "libomp"], dependencies);
    writeErrorLine("installing FalkorDB Lite's macOS OpenMP runtime with Homebrew (libomp)");
    return dependencies.run(install.command, install.args);
}

function codeGraphContextVersion(binary: string, dependencies: DependencyDependencies): string | null {
    const installation = resolveCodeGraphContextInstallation(binary);
    if (!installation) return null;
    // Distribution metadata does not import the CLI or initialize its graph backend.
    return dependencies.capture(installation.python, [
        "-I",
        "-c",
        "from importlib.metadata import version; print(version('codegraphcontext'))"
    ]);
}

export function installCodeGraphContext(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipCodeGraphContext) {
        writeErrorLine("skipping CodeGraphContext installation (AUTODEV_SKIP_CODEGRAPHCONTEXT_INSTALL=1)");
        return 0;
    }
    const configured = options.codegraphcontextBin;
    if (configured) {
        if (dependencies.fileExists(configured)) {
            writeErrorLine(`ok CodeGraphContext executable (${configured})`);
            return 0;
        }
        fail(`CodeGraphContext executable is missing or not executable at AUTODEV_CODEGRAPHCONTEXT_BIN (${configured})`);
    }
    const nativeStatus = ensureFalkorRuntime(dependencies);
    if (nativeStatus !== 0) return nativeStatus;
    const existing = dependencies.codeGraphContextBinary();
    const pinnedVersion = parseCliVersion(options.codegraphcontextPackage);
    const installedVersion = existing ? codeGraphContextVersion(existing, dependencies) : null;
    if (existing && (pinnedVersion === null || installedVersion === pinnedVersion)) {
        writeErrorLine(`ok CodeGraphContext executable (${existing})`);
        return 0;
    }
    const pipx = ensurePipx(options, dependencies);
    writeErrorLine(`${existing ? "reconciling" : "installing"} CodeGraphContext with pipx (${options.codegraphcontextPackage})`);
    const installStatus = dependencies.run(
        pipx,
        ["install", "--upgrade", options.codegraphcontextPackage],
        codeGraphContextInstallEnvironment(existing, dependencies)
    );
    if (installStatus !== 0) return installStatus;

    const updated = dependencies.codeGraphContextBinary();
    if (!updated) fail("CodeGraphContext installation did not produce a resolvable executable");
    const updatedVersion = codeGraphContextVersion(updated, dependencies);
    if (!updatedVersion || (pinnedVersion !== null && updatedVersion !== pinnedVersion)) {
        fail(`CodeGraphContext did not reach pinned version ${pinnedVersion} after pipx installation (found ${updatedVersion ?? "unknown"} at ${updated})`);
    }
    writeErrorLine(`ok CodeGraphContext executable (${updated})`);
    return 0;
}

export function installPythonLanguageServer(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipLanguageServer) {
        writeErrorLine("skipping Python language-server installation (AUTODEV_SKIP_LSP_INSTALL=1)");
        return 0;
    }
    const existing = dependencies.commandPath("pylsp");
    if (existing) {
        writeErrorLine(`ok Python language server (${existing})`);
        return 0;
    }
    const pipx = ensurePipx(options, dependencies);
    writeErrorLine(`installing Python language server with pipx (${options.pythonLanguageServerPackage})`);
    return dependencies.run(pipx, ["install", options.pythonLanguageServerPackage]);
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

/**
Bootstrap the Antigravity CLI from Google's official HTTPS installer.
*/
function installAntigravityFromInstaller(resolvedDependencies: DependencyDependencies, environment: NodeJS.ProcessEnv): void {
    if (resolvedDependencies.platform !== "darwin" && resolvedDependencies.platform !== "linux")
        fail("automatic Antigravity CLI installation supports macOS and Linux");
    const curl = resolvedDependencies.commandPath("curl");
    const bash = resolvedDependencies.commandPath("bash");
    if (!curl || !bash) fail("Antigravity CLI installation requires curl and bash");
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-agy-install-"));
    try {
        const script = path.join(directory, "install.sh");
        writeErrorLine("installing Antigravity CLI from Google's official installer");
        if (
            resolvedDependencies.run(
                curl,
                [
                    "--fail",
                    "--silent",
                    "--show-error",
                    "--location",
                    "--proto",
                    "=https",
                    "--proto-redir",
                    "=https",
                    "--connect-timeout",
                    "15",
                    "--max-time",
                    "60",
                    "--output",
                    script,
                    AGY_INSTALLER_URL
                ],
                environment,
                65_000
            ) !== 0
        )
            fail("Antigravity CLI installer download failed");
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
export function installAntigravity(
    options = resolveDependencyOptions(),
    dependencies?: DependencyDependencies,
    environment: NodeJS.ProcessEnv = process.env
): number {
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
        installAntigravityFromInstaller(resolvedDependencies, environment);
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
The official GitHub MCP server is a Go binary that Homebrew distributes, not
a package in the Runtime's dependency closure. Adopt an installed copy (an
`AUTODEV_GITHUB_MCP_BIN` override included) or install the formula. An
override that is not executable fails rather than being installed over.
*/
export function installGitHubMcpServer(
    options = resolveDependencyOptions(),
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env
): number {
    if (options.skipGitHubMcp) {
        writeErrorLine("skipping GitHub MCP server installation (AUTODEV_SKIP_GITHUB_MCP_INSTALL=1)");
        return 0;
    }
    const existing = resolveGitHubMcpBinary(environment);
    if (existing) {
        writeErrorLine(`ok GitHub MCP server (${existing})`);
        return 0;
    }
    const brew = dependencies.commandPath("brew");
    if (!brew) fail(`Homebrew is required to install the GitHub MCP server (brew install ${GITHUB_MCP_FORMULA})`);
    writeErrorLine("installing the GitHub MCP server with Homebrew");
    const invocation = homebrewInvocation(brew, ["install", GITHUB_MCP_FORMULA], dependencies);
    if (dependencies.run(invocation.command, invocation.args, environment, GITHUB_MCP_INSTALL_TIMEOUT_MS) !== 0)
        fail("GitHub MCP server installation failed");
    const installed = resolveGitHubMcpBinary(environment);
    if (!installed) fail("GitHub MCP server installation did not produce a runnable github-mcp-server");
    writeErrorLine(`ok GitHub MCP server (${installed})`);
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

export function checkCocoIndex(options = resolveDependencyOptions(), environment: NodeJS.ProcessEnv = process.env): number {
    if (options.skipCocoIndex) {
        writeLine("skipping CocoIndex Code executable check (AUTODEV_SKIP_COCOINDEX_INSTALL=1)");
        return 0;
    }
    // The same resolution the MCP launcher uses, because the launcher is what
    // has to run the tool. pipx installs into `~/.local/bin`, which a shell
    // profile puts on PATH and a bare process does not, so a PATH-only lookup
    // reported an installed tool as missing.
    const existing = resolveCocoIndexBinary(environment);
    if (existing) {
        writeLine(`ok CocoIndex Code executable (${existing})`);
        return 0;
    }
    writeLine("missing CocoIndex Code executable ccc (run the installer without AUTODEV_SKIP_COCOINDEX_INSTALL)");
    return 1;
}

export function checkCodeGraphContext(
    options = resolveDependencyOptions(),
    dependencies = defaultDependencies(),
    environment: NodeJS.ProcessEnv = process.env
): number {
    if (options.skipCodeGraphContext) {
        writeLine("skipping CodeGraphContext executable check (AUTODEV_SKIP_CODEGRAPHCONTEXT_INSTALL=1)");
        return 0;
    }
    const configured = options.codegraphcontextBin;
    if (configured) {
        if (dependencies.fileExists(configured)) {
            writeLine(`ok CodeGraphContext executable (${configured})`);
            return 0;
        }
        writeLine(`missing CodeGraphContext executable at AUTODEV_CODEGRAPHCONTEXT_BIN (${configured})`);
        return 1;
    }
    // The same resolution the MCP launcher uses, because the launcher is what
    // has to run the tool. pipx installs into `~/.local/bin`, which a shell
    // profile puts on PATH and a bare process does not, so a PATH-only lookup
    // reported an installed tool as missing -- and then the graph database
    // check beside it answered, which is how a working dependency was reported
    // as missing while the thing that depends on it worked.
    const existing = resolveCodeGraphContextBinary(environment);
    if (existing) {
        writeLine(`ok CodeGraphContext executable (${existing})`);
        return 0;
    }
    writeLine("missing CodeGraphContext executable codegraphcontext (run the installer without AUTODEV_SKIP_CODEGRAPHCONTEXT_INSTALL)");
    return 1;
}

export function checkPythonLanguageServer(options = resolveDependencyOptions(), dependencies = defaultDependencies()): number {
    if (options.skipLanguageServer) {
        writeLine("skipping Python language-server check (AUTODEV_SKIP_LSP_INSTALL=1)");
        return 0;
    }
    const existing = dependencies.commandPath("pylsp");
    if (existing) {
        writeLine(`ok Python language server (${existing})`);
        return 0;
    }
    writeLine("missing Python language server pylsp (run the installer without AUTODEV_SKIP_LSP_INSTALL)");
    return 1;
}

/**
The script's verbs: each installs or checks one native dependency.
*/
const DEPENDENCY_COMMANDS: Readonly<Record<string, (options: DependencyOptions) => number>> = {
    "install-antigravity": (options) => installAntigravity(options),
    "check-antigravity": (options) => checkAntigravity(options),
    "install-github-mcp": (options) => installGitHubMcpServer(options),
    "check-github-mcp": (options) => checkGitHubMcpServer(options),
    "install-cocoindex": (options) => installCocoIndex(options),
    "install-codegraphcontext": (options) => installCodeGraphContext(options),
    "install-pylsp": (options) => installPythonLanguageServer(options),
    "check-cocoindex": (options) => checkCocoIndex(options),
    "check-codegraphcontext": (options) => checkCodeGraphContext(options),
    "check-pylsp": (options) => checkPythonLanguageServer(options),
    "install-playwright-chromium": (options) => installPlaywrightChromium(options),
    "check-playwright-chromium": (options) => checkPlaywrightChromium(options)
};

function cli(argv: string[]): number {
    const command =
        argv.length === 1 && argv[0] !== undefined && Object.hasOwn(DEPENDENCY_COMMANDS, argv[0]) ? DEPENDENCY_COMMANDS[argv[0]] : undefined;
    if (command === undefined) throw new Error(`usage: dependencies ${Object.keys(DEPENDENCY_COMMANDS).join("|")}`);
    return command(resolveDependencyOptions());
}

function runEntryPoint(): void {
    try {
        process.exitCode = cli(process.argv.slice(2));
    } catch (error) {
        writeErrorLine(`dependencies: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
