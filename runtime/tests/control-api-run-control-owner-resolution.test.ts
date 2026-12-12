import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH } from "@simulatorlife/autodev-core";

import { type ControlApiRequestOptions, didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { PROVIDER_ROUTING_OPERATION_NAME } from "../src/operations/autodev.ts";
import { type RouterPersistence, setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "run-control-owner-secret-token-0123456789abcdef0123";
const OPERATOR_ACTOR = "run-control-operator";

function request(method: string, url: string, body?: Record<string, unknown>): IncomingMessage {
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": OPERATOR_ACTOR
    };
    if (body) headers["content-type"] = "application/json";
    return Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
        method,
        url,
        headers
    }) as IncomingMessage;
}

/**
A run-control test double that records method use. Incur binds every command
to its shared registry while constructing the CLI, so reading the injected
owner reference alone does not mean a request invoked it.
*/
function ownerReadCounter(): {
    readonly options: ControlApiRequestOptions;
    readonly reads: () => number;
} {
    let reads = 0;
    const playtestingRunControl = new Proxy(
        {},
        {
            get(_target, property) {
                if (property !== "getCapabilities") return undefined;
                return async () => {
                    reads += 1;
                    throw new Error("run-control invocation observed");
                };
            }
        }
    );
    const options = { playtestingRunControl } as unknown as ControlApiRequestOptions;
    return { options, reads: () => reads };
}

async function dispatch(method: string, pathname: string, options: ControlApiRequestOptions, body?: Record<string, unknown>): Promise<void> {
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        operators: process.env.AUTODEV_CONTROL_OPERATORS
    };
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        // The stub owner is not a real run owner, so a run-control dispatch may
        // fail after resolving it; only the resolution itself is under test.
        try {
            await didHandleControlApiRequest(request(method, pathname, body), responseRecorder(), pathname, options);
        } catch {
            // Only the owner resolution is under test; a later dispatch failure is expected.
        }
    } finally {
        setDefaultPersistenceManager(originalPersistence);
        for (const [name, value] of [
            ["AUTODEV_CONTROL_API_TOKEN", previous.token],
            ["AUTODEV_CONTROL_OPERATORS", previous.operators]
        ] as const) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

test("a provider routing operation never invokes the Playtesting run-control owner", async () => {
    const counter = ownerReadCounter();
    await dispatch("PATCH", `${CONTROL_API_OPERATIONS_PATH}/${PROVIDER_ROUTING_OPERATION_NAME}`, counter.options, {
        provider: "claude",
        scope: "subagent",
        priority: 2
    });
    assert.equal(counter.reads(), 0, "provider routing does not call the Playtesting run owner");
});

test("the Playtesting capabilities operation resolves the shared run-control owner", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-run-control-owner-"));
    const repositoryRoot = path.join(root, "repo");
    const configDirectory = path.join(repositoryRoot, "config");
    mkdirSync(configDirectory, { recursive: true });
    writeFileSync(
        path.join(configDirectory, "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: "fixture/game", baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const counter = ownerReadCounter();
    try {
        await dispatch(
            "POST",
            `${CONTROL_API_OPERATIONS_PATH}/playtesting/capabilities`,
            { ...counter.options, repositoryRoot },
            { workspaceId: "fixture/game" }
        );
        assert.ok(counter.reads() > 0, "the capability operation calls the Playtesting run owner");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
