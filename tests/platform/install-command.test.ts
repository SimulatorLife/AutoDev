import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installedCommandCataloguePath } from "@simulatorlife/autodev-runtime/platform/command-catalogue-install";
import {
    activateMaterializedInstallation,
    installCommandOptionsSchema,
    qualifiedBrowserBridgeRemediation,
    runInstallCommand
} from "@simulatorlife/autodev-runtime/platform/install-command";
import { installedGlobalMcpTargets, runtimeModules, runtimeSourceTree } from "@simulatorlife/autodev-runtime/platform/install-materializer";

import { createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const installerScriptPath = path.join(repositoryRoot, "scripts", "install.sh");

test("global MCP projection targets follow installed CLI harnesses", () => {
    assert.deepEqual(
        installedGlobalMcpTargets(() => false),
        []
    );
    assert.deepEqual(
        installedGlobalMcpTargets((command) => command === "copilot"),
        ["copilotcli"]
    );
    assert.deepEqual(
        installedGlobalMcpTargets((command) => command === "agy"),
        ["antigravity-cli"]
    );
});

/**
The installer entrypoint, in a repository root of its own.

The entrypoint runs from a temporary root that carries the install script, the
package script that calls it, and the Runtime it dispatches to. `pnpm run`
verifies the checkout's dependencies before it runs anything, and that
verification is about the checkout rather than about the installer, so a suite
that ran the package script inside the checkout would fail whenever the
checkout's dependency state moved. The temporary root also keeps the
installer's own repository root away from the operator's `.env` and from the
checkout's configuration.
*/
function withInstallerEntrypointRoot<T>(run: (root: string) => T): T {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-install-entrypoint-"));
    try {
        const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
        mkdirSync(path.join(root, "scripts"), { recursive: true });
        copyFileSync(installerScriptPath, path.join(root, "scripts", "install.sh"));
        // The entrypoint resolves the Runtime CLI and the configuration from
        // its own repository root, and both are the checkout's tracked inputs.
        symlinkSync(path.join(repositoryRoot, "runtime"), path.join(root, "runtime"));
        symlinkSync(path.join(repositoryRoot, "config"), path.join(root, "config"));
        writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({ private: true, scripts: { "install:autodev": manifest.scripts["install:autodev"] } }, null, 2),
            "utf8"
        );
        return run(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

function runInstallerEntrypoint(root: string, arguments_: string[], isPackageScript = false): SpawnSyncReturns<string> {
    return spawnSync(
        isPackageScript ? "pnpm" : "bash",
        [...(isPackageScript ? ["run", "install:autodev"] : [path.join(root, "scripts", "install.sh")]), ...arguments_],
        {
            cwd: root,
            env: {
                ...process.env,
                NODE_OPTIONS: "",
                PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`
            },
            encoding: "utf8",
            timeout: 30_000
        }
    );
}

test("both installer entrypoints reach the canonical CLI and expose install help", () => {
    withInstallerEntrypointRoot((root) => {
        for (const isPackageScript of [false, true]) {
            const result = runInstallerEntrypoint(root, ["--help"], isPackageScript);
            assert.ifError(result.error);
            assert.equal(result.status, 0, result.stderr);
            assert.match(result.stdout, /--materialize-only/u);
            assert.match(result.stdout, /--check/u);
        }
    });
});

test("both installer entrypoints reject incompatible options without installing", () => {
    withInstallerEntrypointRoot((root) => {
        for (const isPackageScript of [false, true]) {
            const result = runInstallerEntrypoint(root, ["--enable-chatgpt-tunnel", "--materialize-only"], isPackageScript);
            assert.ifError(result.error);
            assert.notEqual(result.status, 0, result.stdout);
            assert.match(result.stdout + result.stderr, /ChatGPT tunnel setup requires a normal install/u);
        }
    });
});

test("installer rejects unknown options before performing installation", () => {
    withInstallerEntrypointRoot((root) => {
        const result = runInstallerEntrypoint(root, ["--unknown"]);
        assert.ifError(result.error);
        assert.notEqual(result.status, 0, result.stdout);
        assert.match(result.stdout + result.stderr, /unknown/u);
    });
});

test("an unqualified Browser Bridge fails the install with the route to a qualified one", () => {
    const previous = process.env.AUTODEV_HOME;
    try {
        delete process.env.AUTODEV_HOME;
        const defaulted = qualifiedBrowserBridgeRemediation("/tmp/autodev-install-home", "extension_unqualified");
        assert.match(defaulted, /pnpm run opencli:bridge:build/u);
        assert.match(defaulted, /chrome:\/\/extensions/u);
        assert.match(defaulted, /\/tmp\/autodev-install-home\/\.autodev\/browser-bridge/u);
        process.env.AUTODEV_HOME = "/tmp/autodev-explicit-home";
        assert.match(
            qualifiedBrowserBridgeRemediation("/tmp/autodev-install-home", "extension_unqualified"),
            /\/tmp\/autodev-explicit-home\/browser-bridge/u
        );
        assert.match(qualifiedBrowserBridgeRemediation("/tmp/autodev-install-home", "ambiguous_profile"), /exactly one Chrome profile/u);
        assert.match(qualifiedBrowserBridgeRemediation("/tmp/autodev-install-home", "bridge_module"), /pnpm install/u);
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previous;
    }
});

test("tunnel disable rejects options that require installation", () => {
    assert.throws(() => installCommandOptionsSchema.parse({ materializeOnly: true, disableChatgptTunnel: true }), /requires a normal install/);
    assert.throws(() => installCommandOptionsSchema.parse({ enableChatgptTunnel: true, disableChatgptTunnel: true }), /Choose only one/);
    assert.throws(
        () => installCommandOptionsSchema.parse({ rotateIngressSecret: true, disableChatgptTunnel: true }),
        /Router ingress secret rotation cannot be combined/
    );
});

function withInstallerFixture(
    run: (fixture: {
        repoRoot: string;
        envOutputFile: string;
        execInstall: (options?: {
            readonly arguments_?: readonly string[];
            readonly extraEnvironment?: NodeJS.ProcessEnv;
        }) => SpawnSyncReturns<string>;
    }) => void
): void {
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "autodev-install-env-"));
    const root = realpathSync(temporaryDirectory);
    const repositoryRoot_ = path.join(root, "repo");
    const scriptsDirectory = path.join(repositoryRoot_, "scripts");
    const cliDirectory = path.join(repositoryRoot_, "runtime", "src", "cli");
    const environmentOutputFile = path.join(root, "captured-env.json");
    mkdirSync(scriptsDirectory, { recursive: true });
    mkdirSync(cliDirectory, { recursive: true });
    copyFileSync(installerScriptPath, path.join(scriptsDirectory, "install.sh"));
    writeFileSync(
        path.join(cliDirectory, "autodev.ts"),
        [
            'import { writeFileSync } from "node:fs";',
            "const keys = [",
            '  "AUTODEV_REPO_ROOT",',
            '  "CODEX_HOME",',
            '  "AUTODEV_CHATGPT_ORGANIZATION_ID",',
            '  "AUTODEV_CHATGPT_WORKSPACE_ID",',
            '  "CONTROL_PLANE_TUNNEL_ID",',
            '  "AUTODEV_CHATGPT_TUNNEL_API_KEY",',
            '  "OPENAI_ADMIN_KEY",',
            '  "AUTODEV_TEST_EMPTY_OVERRIDE"',
            "];",
            'if (process.argv[2] !== "install") throw new Error("Expected canonical install command");',
            "const snapshot = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));",
            "writeFileSync(",
            `  ${JSON.stringify(environmentOutputFile)},`,
            "  JSON.stringify({ args: process.argv.slice(3), env: snapshot })",
            ");"
        ].join("\n")
    );
    try {
        const execInstall = ({
            arguments_ = [],
            extraEnvironment = {}
        }: {
            readonly arguments_?: readonly string[];
            readonly extraEnvironment?: NodeJS.ProcessEnv;
        } = {}) => {
            const baseEnvironment: NodeJS.ProcessEnv = {
                HOME: root,
                PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
                ...extraEnvironment
            };
            return spawnSync("bash", [path.join(scriptsDirectory, "install.sh"), ...arguments_], {
                cwd: root,
                env: baseEnvironment,
                encoding: "utf8"
            });
        };
        run({
            repoRoot: repositoryRoot_,
            envOutputFile: environmentOutputFile,
            execInstall
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test("scripts/install.sh loads repository-root .env via --env-file-if-exists and preserves explicit env precedence", () => {
    const installerScript = readFileSync(installerScriptPath, "utf8");
    assert.match(installerScript, /--env-file-if-exists="\$repo_root\/\.env"/);

    withInstallerFixture(({ repoRoot, envOutputFile, execInstall }) => {
        const environmentFile = path.join(repoRoot, ".env");
        writeFileSync(
            environmentFile,
            [
                `CODEX_HOME=${path.join(repoRoot, "dotenv-codex")}`,
                "AUTODEV_CHATGPT_ORGANIZATION_ID=org_from_dotenv",
                "AUTODEV_CHATGPT_WORKSPACE_ID=ws_from_dotenv",
                "CONTROL_PLANE_TUNNEL_ID=tunnel_from_dotenv",
                "AUTODEV_CHATGPT_TUNNEL_API_KEY=runtime_from_dotenv",
                "OPENAI_ADMIN_KEY=admin_from_dotenv",
                "AUTODEV_TEST_EMPTY_OVERRIDE=from_dotenv"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );

        const fromDotenv = execInstall({ arguments_: ["--enable-chatgpt-tunnel"] });
        assert.equal(fromDotenv.status, 0, fromDotenv.stderr);
        const loaded = JSON.parse(readFileSync(envOutputFile, "utf8")) as {
            args: string[];
            env: Record<string, string | null>;
        };
        assert.deepEqual(loaded.args, ["--enable-chatgpt-tunnel"]);
        assert.deepEqual(loaded.env, {
            AUTODEV_REPO_ROOT: repoRoot,
            CODEX_HOME: path.join(repoRoot, "dotenv-codex"),
            AUTODEV_CHATGPT_ORGANIZATION_ID: "org_from_dotenv",
            AUTODEV_CHATGPT_WORKSPACE_ID: "ws_from_dotenv",
            CONTROL_PLANE_TUNNEL_ID: "tunnel_from_dotenv",
            AUTODEV_CHATGPT_TUNNEL_API_KEY: "runtime_from_dotenv",
            OPENAI_ADMIN_KEY: "admin_from_dotenv",
            AUTODEV_TEST_EMPTY_OVERRIDE: "from_dotenv"
        });

        const explicitCodexHome = path.join(repoRoot, "explicit-codex");
        const overridden = execInstall({
            arguments_: ["--check"],
            extraEnvironment: {
                CODEX_HOME: explicitCodexHome,
                AUTODEV_CHATGPT_ORGANIZATION_ID: "org_explicit",
                AUTODEV_CHATGPT_TUNNEL_API_KEY: "runtime_explicit",
                AUTODEV_TEST_EMPTY_OVERRIDE: ""
            }
        });
        assert.equal(overridden.status, 0, overridden.stderr);
        const loadedOverride = JSON.parse(readFileSync(envOutputFile, "utf8")) as {
            args: string[];
            env: Record<string, string | null>;
        };
        assert.deepEqual(loadedOverride.args, ["--check"]);
        assert.deepEqual(loadedOverride.env, {
            AUTODEV_REPO_ROOT: repoRoot,
            CODEX_HOME: explicitCodexHome,
            AUTODEV_CHATGPT_ORGANIZATION_ID: "org_explicit",
            AUTODEV_CHATGPT_WORKSPACE_ID: "ws_from_dotenv",
            CONTROL_PLANE_TUNNEL_ID: "tunnel_from_dotenv",
            AUTODEV_CHATGPT_TUNNEL_API_KEY: "runtime_explicit",
            OPENAI_ADMIN_KEY: "admin_from_dotenv",
            AUTODEV_TEST_EMPTY_OVERRIDE: ""
        });
    });
});

test("[host] normal install checks required Keychain API keys without migrating or overwriting Keychain", async () => {
    const temporaryDirectory = createRouterIngressTemporaryDirectory("ikc-", ".codex");
    const root = realpathSync(temporaryDirectory);
    const previousDisable = process.env.AUTODEV_DISABLE_KEYCHAIN;
    const previousMinimax = process.env.MINIMAX_API_KEY;
    const previousContext7 = process.env.CONTEXT7_API_KEY;
    const codexHome = path.join(root, ".codex");
    const environmentFile = path.join(codexHome, ".env");
    try {
        mkdirSync(codexHome, { recursive: true });
        writeFileSync(environmentFile, ["MINIMAX_API_KEY=minimax-from-dotenv", "CONTEXT7_API_KEY=context7-from-dotenv"].join("\n") + "\n", {
            mode: 0o600
        });
        process.env.AUTODEV_DISABLE_KEYCHAIN = "0";
        process.env.MINIMAX_API_KEY = "minimax-from-env";
        process.env.CONTEXT7_API_KEY = "context7-from-env";
        const calls: string[][] = [];
        const keychainDependencies = {
            platform: "darwin" as const,
            runSecurity: (arguments_: readonly string[]) => {
                calls.push([...arguments_]);
                if (arguments_[0] !== "find-generic-password") {
                    throw new Error(`Unexpected Keychain mutation: ${arguments_.join(" ")}`);
                }
                const service = arguments_[arguments_.indexOf("-s") + 1];
                if (service === "MINIMAX_API_KEY") return "kc-minimax\n";
                throw new Error("not found");
            }
        };
        await assert.rejects(
            () =>
                runInstallCommand(installCommandOptionsSchema.parse({}), {
                    repositoryRoot: path.resolve(path.dirname(installerScriptPath), ".."),
                    home: root,
                    codexHome,
                    keychainDeps: keychainDependencies
                }),
            /Missing required API key\(s\) in macOS Keychain: CONTEXT7_API_KEY/
        );
        assert.ok(
            calls.every((arguments_) => arguments_[0] === "find-generic-password"),
            "install must only check Keychain presence, never write or update items"
        );
        assert.match(readFileSync(environmentFile, "utf8"), /MINIMAX_API_KEY=/);
        assert.match(readFileSync(environmentFile, "utf8"), /CONTEXT7_API_KEY=/);
    } finally {
        if (previousDisable === undefined) delete process.env.AUTODEV_DISABLE_KEYCHAIN;
        else process.env.AUTODEV_DISABLE_KEYCHAIN = previousDisable;
        if (previousMinimax === undefined) delete process.env.MINIMAX_API_KEY;
        else process.env.MINIMAX_API_KEY = previousMinimax;
        if (previousContext7 === undefined) delete process.env.CONTEXT7_API_KEY;
        else process.env.CONTEXT7_API_KEY = previousContext7;
        rmSync(root, { recursive: true, force: true });
    }
});

test("package installer forwards check and explicit tunnel options unchanged", () => {
    const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    withInstallerFixture(({ repoRoot, envOutputFile }) => {
        writeFileSync(
            path.join(repoRoot, "package.json"),
            JSON.stringify({
                private: true,
                scripts: { "install:autodev": manifest.scripts["install:autodev"] }
            })
        );
        for (const arguments_ of [[], ["--check"], ["--enable-chatgpt-tunnel"], ["--disable-chatgpt-tunnel"]]) {
            const result = spawnSync("pnpm", ["run", "install:autodev", ...arguments_], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    NODE_OPTIONS: "",
                    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`
                },
                encoding: "utf8",
                timeout: 30_000
            });
            assert.ifError(result.error);
            assert.equal(result.status, 0, result.stderr);
            const loaded = JSON.parse(readFileSync(envOutputFile, "utf8")) as {
                args: string[];
            };
            assert.deepEqual(loaded.args, arguments_);
        }
    });
});

test("scripts/install.sh continues cleanly when repository-root .env is absent", () => {
    withInstallerFixture(({ repoRoot, envOutputFile, execInstall }) => {
        const result = execInstall({ arguments_: ["--materialize-only"] });
        assert.equal(result.status, 0, result.stderr);
        const loaded = JSON.parse(readFileSync(envOutputFile, "utf8")) as {
            args: string[];
            env: Record<string, string | null>;
        };
        assert.deepEqual(loaded.args, ["--materialize-only"]);
        assert.equal(loaded.env.AUTODEV_REPO_ROOT, repoRoot);
        assert.equal(loaded.env.CODEX_HOME, null);
    });
});

test("the Runtime install source tree includes gateway and MCP child dependencies", () => {
    const codexHome = path.join(tmpdir(), "autodev-install-source-tree-test");
    const tree = runtimeSourceTree(repositoryRoot, codexHome, path.join(codexHome, "node_modules"));
    assert.ok(tree.files.has("platform/mcp-gateway-policy-review.ts"));
    assert.ok(tree.files.has("mcp/autodev-main.ts"), "the installed Runtime must carry the AutoDev MCP entrypoint");
    assert.ok(tree.files.has("operations/autodev.ts"), "the installed AutoDev MCP entrypoint dependencies must be staged");
    assert.ok(tree.files.has("mcp/delivery-main.ts"), "the installed Runtime must carry the Delivery MCP entrypoint");
    assert.ok(tree.files.has("mcp/delivery-server.ts"), "the installed Delivery MCP entrypoint dependencies must be staged");
    const probe = tree.files.get("mcp/chatgpt-supergateway-probe.ts");
    assert.ok(probe, "the installed Runtime must carry the probe used by gateway reconciliation");
    assert.match(Buffer.from(probe).toString("utf8"), /missing-namespaces=/u);
});

/**
A missing source dependency is discovered before any installation state
is touched. The derived inventory no longer requires manual registration.
*/
test("the install refuses a missing Runtime dependency before it touches installation state", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-install-manifest-gap-"));
    const checkout = path.join(root, "repo");
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    try {
        mkdirSync(path.join(checkout, "runtime/src"), { recursive: true });
        writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ engines: { node: ">=26.13.1 <27" } }));
        copyFileSync(path.join(repositoryRoot, "runtime/package.json"), path.join(checkout, "runtime/package.json"));
        for (const modulePath of runtimeModules(repositoryRoot)) {
            const target = path.join(checkout, modulePath);
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, "");
        }
        writeFileSync(path.join(checkout, "runtime/src/shared/output.ts"), 'import "./missing-module.ts";\n');
        const install = () =>
            runInstallCommand(installCommandOptionsSchema.parse({ materializeOnly: true }), {
                repositoryRoot: checkout,
                home,
                codexHome
            });
        await assert.rejects(install, /Missing Runtime dependency: runtime\/src\/shared\/missing-module\.ts/u);
        assert.equal(existsSync(codexHome), false);
        assert.equal(existsSync(home), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

/**
Activation, not materialization, puts the command catalogue live, and it does
so before the gateway reconcile reads the installed revision. A `run_script`
install materializes while the Commands broker supervises it; installing the
catalogue then would revoke the very session running the install. Tests use
only inert local fixture runners, never the machine's live services.
*/
function withActivationFixture(run: (paths: { checkout: string; home: string; codexHome: string; autodevHome: string }) => Promise<void>) {
    return async () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-install-activation-"));
        const checkout = path.join(root, "checkout");
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const autodevHome = path.join(home, ".autodev");
        mkdirSync(path.join(checkout, "config"), { recursive: true });
        copyFileSync(path.join(repositoryRoot, "config", "commands.json"), path.join(checkout, "config", "commands.json"));
        const previousAutodevHome = process.env.AUTODEV_HOME;
        process.env.AUTODEV_HOME = autodevHome;
        try {
            await run({ checkout, home, codexHome, autodevHome });
        } finally {
            if (previousAutodevHome === undefined) delete process.env.AUTODEV_HOME;
            else process.env.AUTODEV_HOME = previousAutodevHome;
            rmSync(root, { recursive: true, force: true });
        }
    };
}

function writeInertActivationRunners(checkout: string, codexHome: string): string {
    const cli = path.join(codexHome, "src", "cli");
    const checkoutCli = path.join(checkout, "src", "cli");
    mkdirSync(cli, { recursive: true });
    mkdirSync(checkoutCli, { recursive: true });
    for (const file of [
        path.join(cli, "commands-service.ts"),
        path.join(cli, "mcp-gateway-service.ts"),
        path.join(checkoutCli, "service-restart.ts")
    ]) {
        writeFileSync(file, "process.exitCode = 1;");
    }
    return cli;
}

test(
    "activation does not publish the catalogue if an essential materialized runner is absent",
    withActivationFixture(async ({ checkout, home, codexHome, autodevHome }) => {
        const installed = installedCommandCataloguePath(codexHome);
        mkdirSync(path.dirname(installed), { recursive: true });
        writeFileSync(installed, "previous revision", { mode: 0o644 });
        const activate = () => activateMaterializedInstallation({ repositoryRoot: checkout, home, codexHome });
        const assertUnchanged = async () => {
            await assert.rejects(activate());
            assert.equal(readFileSync(installed, "utf8"), "previous revision");
            assert.equal(existsSync(installedCommandCataloguePath(autodevHome)), false);
        };
        await assertUnchanged(); // missing installed generation
        const cli = path.join(codexHome, "src", "cli");
        mkdirSync(cli, { recursive: true });
        writeFileSync(path.join(cli, "commands-service.ts"), "process.exitCode = 1;");
        await assertUnchanged(); // missing gateway runner
        writeFileSync(path.join(cli, "mcp-gateway-service.ts"), "process.exitCode = 1;");
        await assertUnchanged(); // missing checkout restart runner
        mkdirSync(path.join(checkout, "src", "cli", "service-restart.ts"), { recursive: true });
        await assertUnchanged(); // non-file restart runner
    })
);

test(
    "activation installs the checkout's command catalogue in both Runtime homes before the gateway reconcile",
    withActivationFixture(async ({ checkout, home, codexHome, autodevHome }) => {
        const observed = path.join(home, "catalogue-observed");
        const cli = writeInertActivationRunners(checkout, codexHome);
        writeFileSync(
            path.join(cli, "commands-service.ts"),
            `import { readFileSync, writeFileSync } from "node:fs";
const source = readFileSync(${JSON.stringify(path.join(checkout, "config", "commands.json"))});
for (const target of ${JSON.stringify([codexHome, autodevHome].map(installedCommandCataloguePath))}) {
    if (!readFileSync(target).equals(source)) throw new Error("catalogue not published");
}
writeFileSync(${JSON.stringify(observed)}, "observed");
process.exitCode = 1;`
        );
        await assert.rejects(activateMaterializedInstallation({ repositoryRoot: checkout, home, codexHome }), /commands-service\.ts failed/u);
        assert.equal(readFileSync(observed, "utf8"), "observed");
        const checkoutCatalogue = readFileSync(path.join(checkout, "config", "commands.json"));
        for (const runtimeHome of [codexHome, autodevHome]) {
            assert.deepEqual(readFileSync(installedCommandCataloguePath(runtimeHome)), checkoutCatalogue, runtimeHome);
        }
    })
);

test(
    "activation refuses an invalid checkout catalogue before it reconciles anything or touches the installed copy",
    withActivationFixture(async ({ checkout, home, codexHome, autodevHome }) => {
        const installed = installedCommandCataloguePath(codexHome);
        mkdirSync(path.dirname(installed), { recursive: true });
        writeFileSync(installed, "previous revision", { mode: 0o644 });
        writeFileSync(
            path.join(checkout, "config", "commands.json"),
            JSON.stringify({ version: 1, commands: { x: { executable: "sh", shell: true } } })
        );
        writeInertActivationRunners(checkout, codexHome);
        await assert.rejects(activateMaterializedInstallation({ repositoryRoot: checkout, home, codexHome }), (error: NodeJS.ErrnoException) => {
            // All runners are present; reject the invalid catalogue before executing one.
            assert.notEqual(error.code, "ENOENT");
            assert.doesNotMatch(error.message, /commands-service\.ts failed/u);
            return true;
        });
        assert.equal(readFileSync(installed, "utf8"), "previous revision");
        assert.equal(existsSync(installedCommandCataloguePath(autodevHome)), false);
    })
);
