import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createAutoDevelopmentCli } from "../../src/operations/autodev.ts";

type CanonicalOperationCli = ReturnType<typeof createAutoDevelopmentCli>;

export function operationCli(root: string, coordinatorSession: string): CanonicalOperationCli {
    return createAutoDevelopmentCli({
        environment: {
            ...process.env,
            CODEX_HOME: root,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: root,
            AUTODEV_INTERNAL_REPO_ROOT: root,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
        },
        operatorActor: "workspace-operator"
    });
}

export async function runCliOperation(cli: CanonicalOperationCli, name: string, arguments_: readonly string[]): Promise<Record<string, unknown>> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve([name, ...arguments_, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.equal(exitCode, 0);
    const envelope = JSON.parse(chunks.join("")) as {
        readonly ok?: boolean;
        readonly data?: Record<string, unknown>;
    } & Record<string, unknown>;
    const data = envelope.ok === true ? envelope.data : envelope;
    assert.ok(data);
    return data;
}

export async function runCliOperationWithConfig(
    cli: CanonicalOperationCli,
    name: string,
    input: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-operation-config-"));
    const configPath = path.join(directory, "config.json");
    writeFileSync(configPath, JSON.stringify({ commands: { [name]: { options: input } } }), "utf8");
    try {
        return await runCliOperation(cli, name, ["--config", configPath]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

export async function runCliOperationFailure(cli: CanonicalOperationCli, name: string, arguments_: readonly string[]): Promise<string> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve([name, ...arguments_, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.notEqual(exitCode, 0);
    return chunks.join("");
}

export async function callMcpOperationFailure(cli: CanonicalOperationCli, name: string, input: Record<string, unknown>): Promise<string> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: input }
            })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.equal(envelope.result?.isError, true);
    const text = envelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(text);
    return text;
}

export function diagnosticCode(value: unknown): string | undefined {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return /autodev_[a-z0-9_]+/u.exec(text)?.[0];
}

export async function callMcpOperation(cli: CanonicalOperationCli, name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: input }
            })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.notEqual(envelope.result?.isError, true);
    const text = envelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(text);
    return JSON.parse(text) as Record<string, unknown>;
}
