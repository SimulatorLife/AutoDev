import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { delimiter } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { LSP_MCP_CONFIG_DIRECTORY, resolveMcpCommand } from "@simulatorlife/autodev-runtime/mcp";

interface LspServerEntry {
    readonly id: string;
    readonly status: string;
    readonly command?: string;
    readonly args?: string[];
    readonly pid?: number;
    readonly workspace_root?: string;
}

interface LspStatus {
    readonly servers: LspServerEntry[];
    readonly unavailable_servers?: { readonly id: string; readonly command: string }[];
}

interface McpResponse {
    readonly id?: number;
    readonly result?: { readonly content?: { readonly text?: string }[] };
}

/**
Call the status tool on the real LSP MCP server, started the way AutoDev's
launcher starts it: the Runtime's own dependency, the Runtime's configuration
directory as the working directory and the Runtime's bin directory ahead of
PATH, so the reported servers are the ones AutoDev provisions.
*/
async function lspServerStatus(arguments_: Record<string, unknown>): Promise<LspStatus> {
    const command = resolveMcpCommand("lsp", {});
    const child = spawn(command.binary, command.args, {
        cwd: LSP_MCP_CONFIG_DIRECTORY,
        env: {
            ...process.env,
            PATH: [...command.pathPrepend, process.env.PATH ?? ""].filter(Boolean).join(delimiter)
        },
        stdio: ["pipe", "pipe", "pipe"]
    });
    let diagnostics = "";
    child.stderr.on("data", (chunk) => {
        diagnostics += String(chunk);
    });
    const pending = new Map<number, (message: McpResponse) => void>();
    const reader = createInterface({ input: child.stdout });
    reader.on("line", (line) => {
        if (!line.trim()) return;
        let message: McpResponse;
        try {
            message = JSON.parse(line);
        } catch {
            return;
        }
        if (message.id === undefined) return;
        const resolve = pending.get(message.id);
        if (!resolve) return;
        pending.delete(message.id);
        resolve(message);
    });
    let nextId = 0;
    const send = (method: string, parameters: unknown): Promise<McpResponse> =>
        new Promise<McpResponse>((resolve, reject) => {
            const id = ++nextId;
            const timer = setTimeout(() => reject(new Error("The LSP MCP server did not answer " + method + ": " + diagnostics)), 30_000);
            pending.set(id, (message) => {
                clearTimeout(timer);
                resolve(message);
            });
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: parameters }) + "\n");
        });
    try {
        await send("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "autodev-lsp-status-test", version: "1.0.0" }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
        const response = await send("tools/call", { name: "lsp_server_status", arguments: arguments_ });
        const text = response.result?.content?.[0]?.text ?? "";
        return JSON.parse(text) as LspStatus;
    } finally {
        reader.close();
        child.kill("SIGTERM");
    }
}

test("the LSP status tool reports the language servers AutoDev provisions before any of them starts", { timeout: 60_000 }, async () => {
    const status = await lspServerStatus({});
    assert.ok(status.servers.length > 0, "a healthy LSP MCP server must report the language servers it can use");
    assert.equal(
        status.servers.some((entry) => entry.status === "running"),
        false,
        "no language server has started yet"
    );
    const python = status.servers.find((entry) => entry.id === "python");
    assert.ok(python, "the configured Python language server must be reported");
    assert.equal(python.status, "available");
    assert.equal(python.command, "pyright-langserver");
    const typescript = status.servers.find((entry) => entry.id === "typescript");
    assert.ok(typescript, "the configured TypeScript language server must be reported");
    assert.equal(typescript.status, "available");
    assert.ok(typescript.command, "an available server must report the command a start would spawn");
    assert.equal(
        (status.unavailable_servers ?? []).some((entry) => entry.id === "typescript" || entry.id === "python"),
        false,
        "a language server AutoDev provisions must never be reported as unavailable"
    );
});

test("the LSP status tool narrows to the requested language server", { timeout: 60_000 }, async () => {
    const status = await lspServerStatus({ server_id: "python" });
    assert.deepEqual(
        status.servers.map((entry) => entry.id),
        ["python"]
    );
    assert.equal(status.servers[0]?.status, "available");
});
