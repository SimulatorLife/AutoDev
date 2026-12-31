import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ensureIngressControlSecret, ingressSocketDirectory } from "@simulatorlife/autodev-runtime/platform/install-state";
import { ingressControlTokenFile } from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { writeKeychainSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

import { createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const repositoryRoot = new URL("../..", import.meta.url).pathname;
const releaseId = "src-0123456789abcdef";
const launcher = join(repositoryRoot, "scripts/run-autodev-model-router.sh");

function writeRelease(codexHome: string, id: string): void {
    const router = join(codexHome, `.${id}`, "router");
    mkdirSync(router, { recursive: true });
    writeFileSync(join(router, "server.ts"), "// worker\n");
    writeFileSync(join(router, "ingress-main.ts"), "// ingress\n");
}

async function installRelease(codexHome: string): Promise<void> {
    writeRelease(codexHome, releaseId);
    symlinkSync(`.${releaseId}`, join(codexHome, "src"));
    await ensureIngressControlSecret(codexHome);
}

function removeLauncherFixture(directory: string): void {
    rmSync(ingressSocketDirectory(join(directory, "codex-home")), {
        recursive: true,
        force: true
    });
    rmSync(directory, { recursive: true, force: true });
}

test("OpenLIT ingress launcher supplies protected OTLP and control-only listener settings", async () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        const fakeNode = join(directory, "node");
        await installRelease(codexHome);
        const otlpToken = "a".repeat(64);
        const controlToken = "b".repeat(64);
        writeFileSync(
            join(codexHome, "openlit-secrets.env"),
            [
                `OPENLIT_OTLP_API_KEY=${otlpToken}`,
                `AUTODEV_CONTROL_API_TOKEN=${controlToken}`,
                `AUTODEV_PLAYTEST_CONTROL_API_TOKEN=${"d".repeat(64)}`,
                `OPENLIT_DB_PASSWORD=${"c".repeat(64)}`
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        writeFileSync(
            fakeNode,
            [
                "#!/usr/bin/env bash",
                String.raw`printf "%s\n" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$AUTODEV_CONTROL_API_LISTEN_HOST" "$AUTODEV_CONTROL_API_LISTEN_PORT" "$AUTODEV_CONTROL_API_TOKEN" "$AUTODEV_PLAYTEST_CONTROL_API_TOKEN" "$AUTODEV_PLAYTEST_CONTROL_API_ACTOR" "$AUTODEV_PLAYTEST_CONTROL_API_ROLE"`,
                ""
            ].join("\n"),
            { mode: 0o700 }
        );
        chmodSync(fakeNode, 0o700);
        const result = spawnSync("bash", [launcher], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: directory,
                CODEX_HOME: codexHome,
                AUTODEV_REPO_ROOT: repositoryRoot,
                AUTODEV_NODE_BIN: fakeNode,
                AUTODEV_SKIP_LAUNCHCTL: "1",
                AUTODEV_PLAYTEST_CONTROL_API_ROLE: "validator"
            }
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.trim().split("\n"), [
            "http://127.0.0.1:4318",
            `Authorization=Bearer%20${otlpToken}`,
            "0.0.0.0",
            "4101",
            controlToken,
            "d".repeat(64),
            "autodev-playtesting-runtime",
            "validator"
        ]);
    } finally {
        removeLauncherFixture(directory);
    }
});

test("OpenLIT ingress launcher withholds the Playtesting service credential until a run-control role is configured", async () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        const fakeNode = join(directory, "node");
        await installRelease(codexHome);
        writeFileSync(
            join(codexHome, "openlit-secrets.env"),
            [`OPENLIT_OTLP_API_KEY=${"a".repeat(64)}`, `AUTODEV_PLAYTEST_CONTROL_API_TOKEN=${"d".repeat(64)}`].join("\n") + "\n",
            { mode: 0o600 }
        );
        writeFileSync(
            fakeNode,
            [
                "#!/usr/bin/env bash",
                `printf "[%s][%s][%s]" "$AUTODEV_PLAYTEST_CONTROL_API_TOKEN" "$AUTODEV_PLAYTEST_CONTROL_API_ACTOR" "$AUTODEV_PLAYTEST_CONTROL_API_ROLE"`,
                ""
            ].join("\n"),
            { mode: 0o700 }
        );
        chmodSync(fakeNode, 0o700);
        for (const role of [undefined, "playtester"]) {
            const environment: NodeJS.ProcessEnv = {
                ...process.env,
                HOME: directory,
                CODEX_HOME: codexHome,
                AUTODEV_REPO_ROOT: repositoryRoot,
                AUTODEV_NODE_BIN: fakeNode,
                AUTODEV_SKIP_LAUNCHCTL: "1"
            };
            delete environment.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
            if (role !== undefined) environment.AUTODEV_PLAYTEST_CONTROL_API_ROLE = role;
            const result = spawnSync("bash", [launcher], { encoding: "utf8", env: environment });
            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.stdout, "[][][]", String(role));
        }
    } finally {
        removeLauncherFixture(directory);
    }
});

test("[host] model router launcher preserves explicit MINIMAX_API_KEY over .env and falls back to macOS Keychain", async () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        const fakeNode = join(directory, "node");
        await installRelease(codexHome);
        writeFileSync(join(codexHome, "openlit-secrets.env"), `OPENLIT_OTLP_API_KEY=${"a".repeat(64)}\n`, { mode: 0o600 });
        writeFileSync(join(codexHome, ".env"), "MINIMAX_API_KEY=minimax-from-dotenv\n", { mode: 0o600 });
        writeFileSync(fakeNode, '#!/usr/bin/env bash\nprintf "%s" "${MINIMAX_API_KEY:-missing}"\n', { mode: 0o700 });
        chmodSync(fakeNode, 0o700);
        const runLauncher = (extraEnvironment: NodeJS.ProcessEnv = {}) => {
            const environment: NodeJS.ProcessEnv = {
                ...process.env,
                HOME: directory,
                CODEX_HOME: codexHome,
                AUTODEV_REPO_ROOT: repositoryRoot,
                AUTODEV_NODE_BIN: fakeNode,
                AUTODEV_SKIP_LAUNCHCTL: "1",
                AUTODEV_DISABLE_KEYCHAIN: "1",
                ...extraEnvironment
            };
            if (!("MINIMAX_API_KEY" in extraEnvironment)) delete environment.MINIMAX_API_KEY;
            return spawnSync("bash", [launcher], {
                encoding: "utf8",
                env: environment
            });
        };

        const fromDotenv = runLauncher();
        assert.equal(fromDotenv.status, 0, fromDotenv.stderr);
        assert.equal(fromDotenv.stdout, "minimax-from-dotenv");

        const fromOverride = runLauncher({ MINIMAX_API_KEY: "minimax-explicit" });
        assert.equal(fromOverride.status, 0, fromOverride.stderr);
        assert.equal(fromOverride.stdout, "minimax-explicit");

        if (process.platform === "darwin") {
            const keychain = join(directory, "router-test.keychain-db");
            execFileSync("/usr/bin/security", ["create-keychain", "-p", "test-pass", keychain]);
            execFileSync("/usr/bin/security", ["unlock-keychain", "-p", "test-pass", keychain]);
            writeFileSync(join(codexHome, ".env"), "", { mode: 0o600 });
            writeKeychainSecret("MINIMAX_API_KEY", "minimax-from-keychain", {
                USER: "router-tester",
                AUTODEV_DISABLE_KEYCHAIN: "0",
                AUTODEV_KEYCHAIN_FILE: keychain
            });
            const fromKeychain = runLauncher({
                USER: "router-tester",
                AUTODEV_DISABLE_KEYCHAIN: "0",
                AUTODEV_KEYCHAIN_FILE: keychain
            });
            assert.equal(fromKeychain.status, 0, fromKeychain.stderr);
            assert.equal(fromKeychain.stdout, "minimax-from-keychain");

            const keychainOverridden = runLauncher({
                USER: "router-tester",
                AUTODEV_DISABLE_KEYCHAIN: "0",
                AUTODEV_KEYCHAIN_FILE: keychain,
                MINIMAX_API_KEY: "minimax-explicit-over-keychain"
            });
            assert.equal(keychainOverridden.status, 0, keychainOverridden.stderr);
            assert.equal(keychainOverridden.stdout, "minimax-explicit-over-keychain");
        }
    } finally {
        removeLauncherFixture(directory);
    }
});

test("the managed launcher pins ingress and initial worker to one published release", async () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        await installRelease(codexHome);
        const successorId = "src-abcdef0123456789";
        writeRelease(codexHome, successorId);
        // Repoint the publication while the launcher is starting.
        writeFileSync(join(codexHome, ".env"), `ln -sfn '.${successorId}' "$CODEX_HOME/src"\n`, { mode: 0o600 });

        writeFileSync(
            join(codexHome, "openlit-secrets.env"),
            [`OPENLIT_OTLP_API_KEY=${"a".repeat(64)}`, `AUTODEV_CONTROL_API_TOKEN=${"b".repeat(64)}`].join("\n") + "\n",
            { mode: 0o600 }
        );
        const fakeNode = join(directory, "node");
        writeFileSync(
            fakeNode,
            [
                "#!/usr/bin/env bash",
                'printf "%s\\n" "$1" "$AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET" "$AUTODEV_ROUTER_RELEASES_DIRECTORY" "$AUTODEV_ROUTER_INITIAL_GENERATION_ID" "$AUTODEV_ROUTER_INITIAL_WORKER_ENTRY" "${AUTODEV_ROUTER_INGRESS_CONTROL_TOKEN-unset}"',
                ""
            ].join("\n"),
            { mode: 0o700 }
        );
        chmodSync(fakeNode, 0o700);
        const result = spawnSync("bash", [launcher], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: directory,
                CODEX_HOME: codexHome,
                AUTODEV_REPO_ROOT: repositoryRoot,
                AUTODEV_NODE_BIN: fakeNode,
                AUTODEV_SKIP_LAUNCHCTL: "1"
            }
        });
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trim().split("\n");
        assert.ok(lines[0]?.endsWith(`/.${releaseId}/router/ingress-main.ts`));
        assert.ok(lines[1]?.endsWith("/control.sock"));
        assert.match(lines[2] ?? "", /codex-home$/u);
        assert.equal(lines[3], releaseId);
        assert.ok(lines[4]?.endsWith(`/.${releaseId}/router/server.ts`));
        assert.equal(lines[5], "unset");
    } finally {
        removeLauncherFixture(directory);
    }
});

test("the launcher requires the control secret provisioned by the installer", async () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        await installRelease(codexHome);
        const tokenFile = ingressControlTokenFile(codexHome);
        unlinkSync(tokenFile);
        const result = spawnSync("bash", [launcher], {
            encoding: "utf8",
            env: { HOME: directory, CODEX_HOME: codexHome, PATH: process.env.PATH }
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /installer-provisioned Router control secret/u);
        assert.throws(() => unlinkSync(tokenFile), { code: "ENOENT" });
    } finally {
        removeLauncherFixture(directory);
    }
});

test("the managed Router requires a complete published release inside CODEX_HOME", () => {
    const directory = createRouterIngressTemporaryDirectory("ol-", "codex-home");
    try {
        const codexHome = join(directory, "codex-home");
        mkdirSync(codexHome);
        const runLauncher = () =>
            spawnSync("bash", [launcher], {
                encoding: "utf8",
                env: {
                    HOME: directory,
                    CODEX_HOME: codexHome,
                    PATH: process.env.PATH
                }
            });
        assert.match(runLauncher().stderr, /no complete published Runtime release/u);

        writeRelease(directory, releaseId);
        symlinkSync(join(directory, `.${releaseId}`), join(codexHome, "src"));
        const result = runLauncher();
        assert.equal(result.status, 1);
        assert.match(result.stderr, /no complete published Runtime release/u);
        assert.equal(result.stdout, "");
    } finally {
        removeLauncherFixture(directory);
    }
});
