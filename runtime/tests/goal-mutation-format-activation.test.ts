import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { reconcileInstalledGoalMutationFormat } from "../src/cli/mcp-gateway-service.ts";
import {
    COMMANDS_SERVICE_HOST_LABEL,
    commandsServiceHostDirectory,
    commandsServiceHostStateFile,
    installedServiceRunner
} from "../src/platform/index.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";

test("installed mutation-format activation requires both committed service generations and holds their reconciliation locks", async () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-format-install-"));
    const root = realpathSync(temporary.path);
    const codexHome = path.join(root, "codex");
    const paths = { repositoryRoot: root, home: root, codexHome };
    const commandsDirectory = commandsServiceHostDirectory(codexHome);
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const priorSource = path.join(codexHome, ".src-old");
    const currentSource = path.join(codexHome, ".src-new");
    for (const directory of [commandsDirectory, gatewayDirectory, priorSource, currentSource]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const sourceLink = path.join(codexHome, "src");
    symlinkSync(currentSource, sourceLink);
    const runningRunner = installedServiceRunner(paths, "cli/mcp-gateway-service.ts");
    const marker = path.join(gatewayDirectory, "goals", "mutation-format.json");
    const state = (source: string) => {
        writeFileSync(
            commandsServiceHostStateFile(codexHome),
            JSON.stringify({
                version: 1,
                label: COMMANDS_SERVICE_HOST_LABEL,
                socketPath: path.join(root, "command.sock"),
                node: process.execPath,
                runner: path.join(source, "cli/commands-service.ts"),
                repositoryRoot: root,
                home: root,
                codexHome,
                generation: "test-committed",
                servicePath: "/usr/bin",
                logDirectory: path.join(commandsDirectory, "logs")
            }),
            { mode: 0o600 }
        );
    };
    let isCommandsReady = true;
    let isGatewayReady = true;
    let shouldRepublishDuringReadiness = false;
    let shouldHaveMarker = false;
    const assertLocks = () => {
        for (const directory of [commandsDirectory, gatewayDirectory]) assert.ok(existsSync(path.join(directory, "install.lock")));
        assert.equal(existsSync(marker), shouldHaveMarker);
    };
    const dependencies = {
        runningRunner,
        isCommandsReady: async () => {
            assertLocks();
            return isCommandsReady;
        },
        isGatewayReady: async () => {
            assertLocks();
            if (shouldRepublishDuringReadiness) {
                unlinkSync(sourceLink);
                symlinkSync(priorSource, sourceLink);
            }
            return isGatewayReady;
        }
    };
    const refuse = async () => {
        await assert.rejects(reconcileInstalledGoalMutationFormat(paths, "current", dependencies), /both committed services/u);
        assert.equal(existsSync(marker), false);
        for (const directory of [commandsDirectory, gatewayDirectory]) assert.equal(existsSync(path.join(directory, "install.lock")), false);
    };
    state(priorSource);
    await refuse();
    state(currentSource);
    isCommandsReady = false;
    await refuse();
    isCommandsReady = true;
    isGatewayReady = false;
    await refuse();
    isGatewayReady = true;
    shouldRepublishDuringReadiness = true;
    await refuse();
    unlinkSync(sourceLink);
    symlinkSync(currentSource, sourceLink);
    shouldRepublishDuringReadiness = false;
    await reconcileInstalledGoalMutationFormat(paths, "current", dependencies);
    assert.equal(readFileSync(marker, "utf8"), '"path-history-v1"');
    shouldHaveMarker = true;
    await reconcileInstalledGoalMutationFormat(paths, "legacy", dependencies);
    assert.equal(readFileSync(marker, "utf8"), '"legacy"');
    for (const directory of [commandsDirectory, gatewayDirectory]) assert.equal(existsSync(path.join(directory, "install.lock")), false);
});
