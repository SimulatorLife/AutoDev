import assert from "node:assert/strict";
import test from "node:test";

import { chatgptBackendPoolConfigSchema } from "../src/mcp/chatgpt-backend-pool.ts";
import { COMMANDS_SERVICE_HOST_LABEL, type CommandsServiceHostState } from "../src/platform/commands-service-host.ts";
import { gatewayCommandsServiceConnection } from "../src/platform/mcp-gateway-daemon.ts";

test("a configured Commands route requires protected service state and a key", () => {
    const poolConfig = chatgptBackendPoolConfigSchema.parse({
        version: 1,
        servers: {
            "worker.commands": {
                kind: "admitted",
                role: "worker",
                server: "commands",
                tools: ["test"]
            }
        }
    });

    const state: CommandsServiceHostState = {
        version: 1,
        label: COMMANDS_SERVICE_HOST_LABEL,
        socketPath: "/tmp/commands.sock",
        node: process.execPath,
        runner: "/tmp/commands-service.ts",
        repositoryRoot: "/tmp/repository",
        codexHome: "/tmp/.codex",
        home: "/tmp/home",
        generation: "runtime-generation",
        servicePath: "/tmp/service-path",
        logDirectory: "/tmp/logs"
    };

    assert.throws(
        () => gatewayCommandsServiceConnection(poolConfig, null, "a".repeat(64)),
        /Runtime Commands service state or authentication key is missing/u
    );
    assert.throws(
        () => gatewayCommandsServiceConnection(poolConfig, state, null),
        /Runtime Commands service state or authentication key is missing/u
    );
});
