import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { LSP_MCP_CONFIG_DIRECTORY, resolveMcpCommand } from "@simulatorlife/autodev-runtime/mcp";

import { findExecutable } from "../../runtime/src/shared/executable-path.ts";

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
    readonly result?: {
        readonly content?: { readonly text?: string }[];
        readonly isError?: boolean;
        readonly tools?: readonly { readonly name: string; readonly inputSchema?: { readonly properties?: Record<string, unknown> } }[];
    };
}

/**
Call the status tool on the real LSP MCP server, started the way AutoDev's
launcher starts it: the Runtime's own dependency, the Runtime's configuration
directory as the working directory and the Runtime's bin directory ahead of
PATH, so the reported servers are the ones AutoDev provisions.
*/
type LspMcpCall = (method: string, parameters: unknown) => Promise<McpResponse>;

async function withLspMcpSession<T>(
    run: (send: LspMcpCall) => Promise<T>,
    workspace?: string,
    isLaunchFromWorkspace = false,
    configDirectory = LSP_MCP_CONFIG_DIRECTORY
): Promise<T> {
    const command = resolveMcpCommand("lsp", {});
    // The TypeScript language server leaves an empty folder per start in TMPDIR.
    const temporary = mkdtempSync(join(tmpdir(), "autodev-lsp-session-"));
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        TMPDIR: temporary,
        PATH: [...command.pathPrepend, process.env.PATH ?? ""].filter(Boolean).join(delimiter)
    };
    if (isLaunchFromWorkspace) {
        delete environment.AUTODEV_MCP_WORKSPACE;
        const outer = join(workspace!, "..");
        environment.HOME = outer;
        environment.CODEX_HOME = join(outer, ".codex");
        environment.AUTODEV_HOME = join(outer, ".autodev");
        environment.LSP_WORKSPACE_ROOT = outer; // an enclosing override may not enlarge the inferred workspace
    } else if (workspace !== undefined) {
        environment.AUTODEV_MCP_WORKSPACE = workspace;
    }
    const arguments_ = isLaunchFromWorkspace ? [join(import.meta.dirname, "..", "..", "runtime", "src", "mcp", "launcher.ts"), "lsp"] : command.args;
    const child = spawn(command.binary, arguments_, {
        cwd: isLaunchFromWorkspace ? workspace : configDirectory,
        env: environment,
        stdio: ["pipe", "pipe", "pipe"]
    });
    const exited = once(child, "exit");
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
        return await run(send);
    } finally {
        reader.close();
        child.kill("SIGTERM");
        await exited;
        rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

async function lspServerStatus(arguments_: Record<string, unknown>): Promise<LspStatus> {
    return withLspMcpSession(async (send) => {
        const response = await send("tools/call", { name: "lsp_server_status", arguments: arguments_ });
        return JSON.parse(response.result?.content?.[0]?.text ?? "") as LspStatus;
    });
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

interface SymbolLookup {
    readonly matches_found?: number;
    readonly symbol_name?: string;
    readonly match?: { readonly name?: string; readonly path?: string; readonly line?: number };
    readonly status?: string;
    readonly reason?: string;
    readonly suggestion?: string;
    readonly total_count?: number;
    readonly query_coverage?: readonly { readonly server_id: string; readonly workspace_root: string; readonly status: string }[];
}

function lookupPayload(response: McpResponse): SymbolLookup {
    return JSON.parse(response.result?.content?.[0]?.text ?? "") as SymbolLookup;
}

test("cold LSP symbol search distinguishes unstarted language servers from a completed semantic query", { timeout: 120_000 }, async (t) => {
    const temporary = mkdtempSync(join(tmpdir(), "autodev-lsp-cold-"));
    const root = realpathSync(temporary);
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const name = "autodevColdLookupWitness";
    const file = join(workspace, "witness.ts");
    // Use the exact installed TypeScript package as the existing gateway LSP fixture does.
    symlinkSync(join(import.meta.dirname, "..", "..", "node_modules"), join(workspace, "node_modules"));
    writeFileSync(join(workspace, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }));
    writeFileSync(file, `export function ${name}(): number { return 42; }\n`);
    const outside = join(root, "outside.ts");
    writeFileSync(outside, "export const autodevOutsideScopeWitness = 1;\n");
    const escaped = join(workspace, "escaped.ts");
    symlinkSync(outside, escaped);
    try {
        await withLspMcpSession(async (send) => {
            const call = (tool: string, arguments_: Record<string, unknown>) => send("tools/call", { name: tool, arguments: arguments_ });
            const status = JSON.parse((await call("lsp_server_status", {})).result?.content?.[0]?.text ?? "") as LspStatus;
            assert.equal(
                status.servers.some((entry) => entry.status === "running"),
                false
            );
            const tools = await send("tools/list", {});
            await t.test("public tool discovery exposes the supported file-scoped recovery", () => {
                const find = tools.result?.tools?.find((tool) => tool.name === "lsp_find_symbol");
                assert.ok(find?.inputSchema?.properties?.file_path, "the supported absolute file_path must be discoverable");
            });

            const arguments_ = { name, kind: "Function", include: [] };
            const cold = await call("lsp_find_symbol", arguments_);
            await t.test("cold known-present symbol returns an explicit readiness result, not a no-match", () => {
                const payload = lookupPayload(cold);
                // Hosted clients hide isError payloads as generic INVALID_ARGUMENT.
                // Lack of a semantic observation is an ordinary typed incomplete result.
                assert.notEqual(cold.result?.isError, true);
                assert.equal(payload.status, "not_ready");
                assert.equal(payload.reason, "no_active_server");
                assert.match(payload.suggestion ?? "", /absolute|file_path|document.symbol/i);
                assert.equal(payload.matches_found, undefined);
            });

            const coldWorkspace = await call("lsp_workspace_symbols", { query: name });
            await t.test("workspace-symbol search also distinguishes unstarted servers from an empty answer", () => {
                const payload = lookupPayload(coldWorkspace);
                assert.notEqual(coldWorkspace.result?.isError, true);
                assert.equal(payload.status, "not_ready");
                assert.equal(payload.reason, "no_active_server");
                assert.equal(payload.total_count, undefined);
            });

            const relative = await call("lsp_document_symbols", { file_path: "witness.ts" });
            await t.test("relative path rejection provides a concrete absolute-path correction", () => {
                assert.equal(relative.result?.isError, true);
                assert.match(relative.result?.content?.[0]?.text ?? "", /absolute/i);
            });

            await t.test("a bound workspace rejects sibling, symlink, parent root and mixed warm-up before any server starts", async () => {
                for (const [tool, input] of [
                    ["lsp_find_symbol", { ...arguments_, file_path: outside }],
                    ["lsp_document_symbols", { file_path: escaped }],
                    ["lsp_start_server", { server_id: "typescript", workspace_root: root }],
                    ["lsp_index_files", { files: [file, outside] }]
                ] as const) {
                    const denied = await call(tool, input);
                    assert.equal(denied.result?.isError, true, tool);
                    assert.match(denied.result?.content?.[0]?.text ?? "", /admitted workspace/u);
                    assert.doesNotMatch(denied.result?.content?.[0]?.text ?? "", /autodevOutsideScopeWitness/u);
                }
                const afterDenials = JSON.parse((await call("lsp_server_status", {})).result?.content?.[0]?.text ?? "") as LspStatus;
                assert.equal(
                    afterDenials.servers.some((entry) => entry.status === "running"),
                    false,
                    "mixed warm-up was rejected atomically"
                );
            });
            const opened = await call("lsp_document_symbols", { file_path: file });
            assert.notEqual(opened.result?.isError, true);
            assert.match(opened.result?.content?.[0]?.text ?? "", new RegExp(name, "u"));
            const warm = await call("lsp_find_symbol", arguments_);
            await t.test("identical warm workspace query returns the exact existing declaration", () => {
                assert.notEqual(warm.result?.isError, true);
                const payload = lookupPayload(warm);
                assert.ok((payload.matches_found ?? 0) > 0);
                assert.equal(payload.match?.name, name);
                assert.equal(payload.match?.path, file);
                assert.equal(payload.match?.line, 1);
                assert.equal(payload.status, "observed");
                assert.deepEqual(payload.query_coverage, [
                    { server_id: "typescript", workspace_root: workspace, status: "observed", outside_scope_filtered: 0 }
                ]);
            });
            await t.test("workspace search cannot expose a symlinked outside symbol but can use an in-root alias", async () => {
                const outsideLookup = await call("lsp_find_symbol", { ...arguments_, name: "autodevOutsideScopeWitness" });
                const outsidePayload = lookupPayload(outsideLookup);
                assert.equal(outsidePayload.status, "observed");
                assert.equal(outsidePayload.matches_found, 0);
                assert.equal(outsidePayload.match, undefined);
                const alias = join(workspace, "within.ts");
                symlinkSync(file, alias);
                const aliasResult = await call("lsp_find_symbol", { ...arguments_, file_path: alias });
                assert.equal(lookupPayload(aliasResult).match?.name, name);
            });
            const scoped = await call("lsp_find_symbol", { ...arguments_, file_path: file });
            await t.test("advertised file scope actually resolves the declaration and safe nonmatches", async () => {
                assert.notEqual(scoped.result?.isError, true);
                assert.equal(lookupPayload(scoped).match?.name, name);
                const absent = await call("lsp_find_symbol", { ...arguments_, name: "autodevCertainlyAbsentWitness", file_path: file });
                assert.notEqual(absent.result?.isError, true);
                assert.equal(lookupPayload(absent).matches_found, 0);
            });
            await t.test("workspace queries cover both real TypeScript roots and preserve observed nonmatches", async () => {
                const second = join(workspace, "second");
                mkdirSync(second);
                writeFileSync(join(second, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }));
                const secondFile = join(second, "second.ts");
                const secondName = "autodevSecondLookupWitness";
                writeFileSync(secondFile, `export function ${secondName}(): number { return 43; }\n`);
                const openSecond = await call("lsp_document_symbols", { file_path: secondFile });
                assert.notEqual(openSecond.result?.isError, true);
                const both = lookupPayload(await call("lsp_find_symbol", { ...arguments_, name: secondName }));
                assert.equal(both.status, "observed");
                assert.equal(both.match?.path, secondFile);
                assert.deepEqual(new Set(both.query_coverage?.map((scope) => scope.workspace_root)), new Set([workspace, second]));
                const missing = lookupPayload(await call("lsp_workspace_symbols", { query: "autodevCertainlyAbsentWitness" }));
                assert.equal(missing.status, "observed");
                assert.equal(missing.total_count, 0);
                const stopSecond = await call("lsp_stop_server", { server_id: "typescript", workspace_root: second });
                assert.notEqual(stopSecond.result?.isError, true);
            });
            await t.test("a real Python server participates alongside TypeScript", async () => {
                const pythonRoot = join(workspace, "python");
                mkdirSync(pythonRoot);
                const pythonFile = join(pythonRoot, "witness.py");
                const pythonName = "autodev_python_lookup_witness";
                writeFileSync(join(pythonRoot, "pyrightconfig.json"), JSON.stringify({ include: ["witness.py"] }));
                writeFileSync(pythonFile, `def ${pythonName}() -> int:\n    return 44\n`);
                const openedPython = await call("lsp_document_symbols", { file_path: pythonFile });
                assert.notEqual(openedPython.result?.isError, true);
                assert.match(openedPython.result?.content?.[0]?.text ?? "", new RegExp(pythonName, "u"));
                const acrossLanguages = lookupPayload(await call("lsp_find_symbol", { ...arguments_, name: pythonName }));
                assert.equal(acrossLanguages.status, "observed");
                assert.equal(acrossLanguages.match?.path, pythonFile);
                assert.deepEqual(new Set(acrossLanguages.query_coverage?.map((scope) => scope.server_id)), new Set(["typescript", "python"]));
                const stoppedPython = await call("lsp_stop_server", { server_id: "python", workspace_root: pythonRoot });
                assert.notEqual(stoppedPython.result?.isError, true);
            });
            const stopped = await call("lsp_stop_server", { server_id: "typescript", workspace_root: workspace });
            assert.notEqual(stopped.result?.isError, true);
            const afterStop = lookupPayload(await call("lsp_find_symbol", arguments_));
            assert.equal(afterStop.reason, "no_active_server");
            assert.equal(afterStop.matches_found, undefined);
        }, workspace);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an admitted project without a marker never starts a language server at an enclosing project root", { timeout: 60_000 }, async () => {
    const temporary = mkdtempSync(join(tmpdir(), "autodev-lsp-bound-root-"));
    const root = realpathSync(temporary);
    const workspace = join(root, "child");
    mkdirSync(workspace);
    const file = join(workspace, "inside.ts");
    writeFileSync(file, "export const admittedRootWitness = 1;\n");
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["**/*.ts"] }));
    symlinkSync(join(import.meta.dirname, "..", "..", "node_modules"), join(workspace, "node_modules"));
    try {
        await withLspMcpSession(
            async (send) => {
                const opened = await send("tools/call", { name: "lsp_document_symbols", arguments: { file_path: file } });
                assert.notEqual(opened.result?.isError, true);
                assert.match(opened.result?.content?.[0]?.text ?? "", /admittedRootWitness/u);
                const status = await send("tools/call", { name: "lsp_server_status", arguments: {} });
                const state = JSON.parse(status.result?.content?.[0]?.text ?? "") as LspStatus;
                assert.deepEqual(
                    state.servers.filter((entry) => entry.status === "running").map((entry) => entry.workspace_root),
                    [workspace]
                );
                await send("tools/call", { name: "lsp_stop_server", arguments: { server_id: "typescript", workspace_root: workspace } });
            },
            workspace,
            true
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test(
    "workspace query coverage preserves unsupported, failed and cancelled timeout outcomes alongside an observed server",
    { timeout: 60_000 },
    async () => {
        const temporary = mkdtempSync(join(tmpdir(), "autodev-lsp-query-coverage-"));
        const root = realpathSync(temporary);
        const workspace = join(root, "workspace");
        mkdirSync(workspace);
        const serverScript = join(root, "server.cjs");
        const cancellationReceipt = join(root, "cancelled");
        writeFileSync(
            serverScript,
            String.raw`
const fs = require("node:fs");
const mode = process.argv[2], receipt = process.argv[3];
let data = Buffer.alloc(0);
function reply(message) {
    const body = Buffer.from(JSON.stringify(message));
    process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\r\n\r\n"), body]));
}
process.stdin.on("data", chunk => {
    data = Buffer.concat([data, chunk]);
    for (;;) {
        const separator = data.indexOf("\r\n\r\n");
        if (separator < 0) return;
        const size = Number(/Content-Length: (\d+)/i.exec(data.subarray(0, separator).toString())[1]);
        const start = separator + 4;
        if (data.length < start + size) return;
        const request = JSON.parse(data.subarray(start, start + size));
        data = data.subarray(start + size);
        if (request.method === "initialize") {
            reply({ jsonrpc: "2.0", id: request.id, result: { capabilities: { workspaceSymbolProvider: mode !== "unsupported" } } });
        } else if (request.method === "workspace/symbol") {
            if (mode === "failed") reply({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "fixture failure" } });
            else if (mode === "observed") reply({ jsonrpc: "2.0", id: request.id, result: [] });
        } else if (request.method === "$/cancelRequest") {
            fs.appendFileSync(receipt, mode + "\n");
            reply({ jsonrpc: "2.0", id: request.params.id, error: { code: -32800, message: "cancelled" } });
        } else if (request.method === "shutdown") reply({ jsonrpc: "2.0", id: request.id, result: null });
        else if (request.method === "exit") process.exit(0);
    }
});
`
        );
        const modes = ["unsupported", "failed", "timeout", "observed"];
        writeFileSync(
            join(root, "lsp-mcp.json"),
            JSON.stringify({
                servers: modes.map((mode) => ({
                    id: "fixture-" + mode,
                    extensions: [".fixture-" + mode],
                    languageIds: ["fixture-" + mode],
                    command: process.execPath,
                    args: [serverScript, mode, cancellationReceipt],
                    rootPatterns: []
                }))
            })
        );
        try {
            await withLspMcpSession(
                async (send) => {
                    const call = (name: string, arguments_: Record<string, unknown>) => send("tools/call", { name, arguments: arguments_ });
                    for (const mode of modes) {
                        const started = await call("lsp_start_server", { server_id: "fixture-" + mode, workspace_root: workspace });
                        assert.notEqual(started.result?.isError, true, started.result?.content?.[0]?.text);
                        if (mode !== "unsupported") continue;
                        const unsupported = lookupPayload(await call("lsp_workspace_symbols", { query: "none" }));
                        assert.equal(unsupported.reason, "unsupported");
                        assert.equal(unsupported.total_count, undefined);
                    }
                    const result = lookupPayload(await call("lsp_workspace_symbols", { query: "none" }));
                    assert.equal(result.status, "partial");
                    assert.equal(result.total_count, 0);
                    assert.deepEqual(
                        new Map(result.query_coverage?.map((scope) => [scope.server_id, scope.status])),
                        new Map(modes.map((mode) => ["fixture-" + mode, mode]))
                    );
                    for (let attempts = 0; attempts < 20; attempts++) {
                        if (existsSync(cancellationReceipt) && readFileSync(cancellationReceipt, "utf8").includes("timeout")) break;
                        await new Promise((resolve) => setTimeout(resolve, 50));
                    }
                    assert.equal(readFileSync(cancellationReceipt, "utf8"), "timeout\n");
                    for (const mode of modes) await call("lsp_stop_server", { server_id: "fixture-" + mode, workspace_root: workspace });
                    renameSync(workspace, join(root, "original"));
                    mkdirSync(workspace);
                    const denied = await call("lsp_start_server", { server_id: "fixture-observed", workspace_root: workspace });
                    assert.equal(denied.result?.isError, true, "same-path physical replacement is not the admitted workspace");
                },
                workspace,
                false,
                root
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "C++ answers cross files, stop at the workspace and return after a restart",
    { timeout: 60_000, skip: findExecutable("clangd") === null ? "clangd is not installed" : false },
    async () => {
        const temporary = mkdtempSync(join(tmpdir(), "autodev-lsp-cpp-"));
        const root = realpathSync(temporary);
        const workspace = join(root, "workspace");
        const sdk = join(root, "sdk");
        mkdirSync(workspace);
        mkdirSync(sdk);
        const header = join(workspace, "lib.h");
        const library = join(workspace, "lib.cpp");
        const main = join(workspace, "main.cpp");
        const outside = join(sdk, "outside.h");
        writeFileSync(outside, "int outsideWitness();\n");
        writeFileSync(header, "int addWitness(int a, int b);\n");
        writeFileSync(library, '#include "lib.h"\nint addWitness(int a, int b) { return a + b; }\n');
        writeFileSync(
            main,
            '#include "lib.h"\n#include "outside.h"\nint main() { return addWitness(1, 2) + outsideWitness(); }\nint broken() { return missingName; }\n'
        );
        const commands = [library, main].map((file) => ({ directory: workspace, file, arguments: ["clang++", "-I" + sdk, "-c", file] }));
        writeFileSync(join(workspace, "compile_commands.json"), JSON.stringify(commands));
        try {
            await withLspMcpSession(async (send) => {
                const call = async (name: string, arguments_: Record<string, unknown>) => {
                    const { result } = await send("tools/call", { name, arguments: arguments_ });
                    return { isError: result?.isError === true, payload: JSON.parse(result?.content?.[0]?.text ?? "") as Record<string, any> };
                };
                const paths = (items: readonly { readonly path: string }[]) => new Set(items.map((item) => item.path));
                const references = async () => {
                    const { isError, payload } = await call("lsp_find_references", { file_path: header, line: 1, column: 6 });
                    assert.equal(isError, false, JSON.stringify(payload));
                    return paths(payload.references);
                };

                const { payload: diagnostics } = await call("lsp_diagnostics", { file_path: main });
                assert.deepEqual(
                    diagnostics.diagnostics.map((entry: { readonly code: string }) => entry.code),
                    ["undeclared_var_use"]
                );
                await call("lsp_document_symbols", { file_path: library });
                assert.deepEqual(await references(), new Set([header, library, main]));

                // A definition may name a header outside the workspace, as a compiler
                // error would; a search never lists it and no tool opens it.
                const definition = await call("lsp_goto_definition", { file_path: main, line: 3, column: 42 });
                assert.deepEqual(paths(definition.payload.definitions), new Set([outside]));
                const search = await call("lsp_find_symbol", { name: "outsideWitness" });
                assert.equal(search.payload.matches_found, 0);
                assert.equal(search.payload.query_coverage[0].outside_scope_filtered, 1);
                assert.equal((await call("lsp_document_symbols", { file_path: outside })).isError, true);

                const stopped = await call("lsp_stop_server", { server_id: "cpp", workspace_root: workspace });
                assert.equal(stopped.payload.was_running, true);
                assert.equal((await call("lsp_find_symbol", { name: "addWitness" })).payload.reason, "no_active_server");
                await call("lsp_document_symbols", { file_path: main });
                await call("lsp_document_symbols", { file_path: library });
                assert.deepEqual(await references(), new Set([header, library, main]), "the same answer after a restart");
                await call("lsp_stop_server", { server_id: "cpp", workspace_root: workspace });
            }, workspace);
        } finally {
            rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
    }
);
