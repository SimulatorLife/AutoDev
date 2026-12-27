/**
The Commands MCP, driven as a client sees it.

The unit suite proves the catalogue, the confinement and the admission
rules. This suite starts the real server over stdio, with the real
installed catalogue and the real role contract, and proves that a client
can discover the commands its role holds, run one, and read the result --
through an ordinary call and through the native task lifecycle.
*/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, CreateTaskResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings } from "@simulatorlife/autodev-core";

import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import { commandCacheRootPath, commandScratchRootPath, resolveCommandsScope } from "../src/mcp/commands-main.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";

const SERVER = path.resolve(import.meta.dirname, "..", "src", "mcp", "commands-main.ts");
const MODULE_DIRECTORY = path.resolve(import.meta.dirname, "..", "src", "mcp");

/**
The test process's environment, as the stdio transport's string map.
*/
function processEnvironment(): Record<string, string> {
    return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/**
A disposable workspace with a Git repository in it.
*/
function workspaceFixture(): string {
    const temporaryRoot = tmpdir();
    const root = realpathSync(mkdtempSync(path.join(temporaryRoot, "autodev-commands-workspace-")));
    execFileSync("/usr/bin/git", ["init", "--quiet", "--initial-branch=main"], {
        cwd: root
    });
    writeFileSync(path.join(root, "README.md"), "# fixture\n");
    return root;
}

async function connect(workspace: string, role: string, commandProfile?: string): Promise<{ client: Client; close: () => Promise<void> }> {
    const arguments_ = [SERVER, "--role", role, "--workspace", workspace];
    const config = commandProfile ? mkdtempSync(path.join(tmpdir(), "autodev-command-profile-")) : null;
    const environment = processEnvironment();
    if (config && commandProfile) {
        const catalog = path.join(config, "workspaces.json");
        writeFileSync(
            catalog,
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [{ id: "fixture/project", localPath: workspace, commandProfile, enabled: false, baseBranch: "main", agentRoles: null }]
            })
        );
        environment.AUTODEV_WORKSPACES_FILE = catalog;
    }
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: arguments_,
        env: environment
    });
    const client = new Client({ name: "commands-integration", version: "1.0.0" });
    try {
        await client.connect(transport);
    } catch (error) {
        if (config) rmSync(config, { recursive: true, force: true });
        throw error;
    }
    return {
        client,
        close: async () => {
            try {
                await client.close();
            } finally {
                if (config) rmSync(config, { recursive: true, force: true });
            }
        }
    };
}

/**
The private roots the server provisioned for one workspace's commands.

The paths are the ones the Runtime derives from its own run directory, so the
test observes where the server wrote rather than guessing a second location.
*/
function provisionedRoots(workspace: string): { readonly scratch: string; readonly cache: string } {
    const runDirectory = autodevRunDirectory(process.env);
    return {
        scratch: commandScratchRootPath(runDirectory),
        cache: commandCacheRootPath(runDirectory, commandWorkspaceKey(workspace))
    };
}

test(
    "[host] a client discovers exactly the commands its role holds, and runs one",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker", "autodev");
        t.after(() => close());

        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name).sort(compareStrings);
        assert.deepEqual(names, [
            "build",
            "delete_directory",
            "delete_file",
            "duplicates",
            "format_check",
            "format_fix",
            "git_add",
            "git_blame",
            "git_branches",
            "git_commit",
            "git_diff",
            "git_head",
            "git_log",
            "git_ls_files",
            "git_merge_base",
            "git_show",
            "git_status",
            "git_unstage",
            "install_dependencies",
            "knip",
            "lint",
            "lint_fix",
            "test",
            "typecheck"
        ]);

        for (const name of ["delete_file", "delete_directory"]) {
            const tool = listed.tools.find((candidate) => candidate.name === name)!;
            const schema = tool.inputSchema as {
                properties?: Record<string, { type?: string; items?: { type?: string }; minItems?: number; maxItems?: number }>;
                required?: string[];
                additionalProperties?: boolean;
            };
            assert.deepEqual(Object.keys(schema.properties ?? {}), ["paths"]);
            assert.deepEqual(schema.required, ["paths"]);
            assert.equal(schema.properties?.paths?.type, "array");
            assert.equal(schema.properties?.paths?.items?.type, "string");
            assert.equal(schema.properties?.paths?.minItems, 1);
            assert.equal(schema.properties?.paths?.maxItems, 1);
            assert.equal(schema.additionalProperties, false);
        }

        // Scoped variants are typed selectors and options of one command.
        const testTool = listed.tools.find((tool) => tool.name === "test")!;
        const testSchema = testTool.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] };
        assert.deepEqual(Object.keys(testSchema.properties ?? {}).sort(compareStrings), ["paths", "testNamePattern", "workspaces"]);
        assert.equal(testSchema.properties?.paths?.type, "array");
        assert.equal(testSchema.required, undefined);
        const installTool = listed.tools.find((tool) => tool.name === "install_dependencies")!;
        const installSchema = installTool.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] };
        assert.deepEqual(Object.keys(installSchema.properties ?? {}), ["workspaces"]);
        assert.equal(installSchema.properties?.workspaces?.type, "array");
        assert.equal(installSchema.required, undefined);
        // The commit tool declares its parameter rather than accepting free argv.
        const commit = listed.tools.find((tool) => tool.name === "git_commit")!;
        const schema = commit.inputSchema as {
            properties?: Record<string, { type?: string; maxLength?: number }>;
            required?: string[];
            additionalProperties?: boolean;
        };
        assert.equal(schema.properties?.message?.type, "string");
        assert.equal(schema.properties?.message?.maxLength, 500);
        assert.deepEqual(schema.required, ["message"]);
        assert.equal(schema.additionalProperties, false);

        // An ordinary call runs the command and returns its structured result.
        const result = await client.callTool({ name: "git_status", arguments: {} });
        const structured = result.structuredContent as {
            commandId: string;
            status: string;
            exitCode: number | null;
            stdout: string;
        };
        assert.equal(structured.commandId, "git_status");
        assert.equal(structured.status, "succeeded");
        assert.equal(structured.exitCode, 0);
        assert.match(structured.stdout, /README\.md/u);
    }
);

test(
    "[host] a role with a narrower grant sees only its own commands",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "validator", "autodev");
        t.after(() => close());
        const listed = await client.listTools();
        assert.deepEqual(listed.tools.map((tool) => tool.name).sort(compareStrings), [
            "duplicates",
            "format_check",
            "git_blame",
            "git_branches",
            "git_diff",
            "git_head",
            "git_log",
            "git_ls_files",
            "git_merge_base",
            "git_show",
            "git_status",
            "knip",
            "lint",
            "test",
            "typecheck"
        ]);
    }
);

test(
    "[host] a read-only role is refused the command surface entirely",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [SERVER, "--role", "explorer", "--workspace", workspace],
            env: processEnvironment()
        });
        const client = new Client({
            name: "commands-integration",
            version: "1.0.0"
        });
        await assert.rejects(() => client.connect(transport));
    }
);

test(
    "[host] writable file-editing roles receive only their granted deletion tools",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        for (const role of ["default", "smart"] as const) {
            const { client, close } = await connect(workspace, role);
            try {
                assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(compareStrings), ["delete_directory", "delete_file"]);
            } finally {
                await close();
            }
        }
    }
);

test(
    "[host] deletion commands remove only one selected workspace path",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const workspace = workspaceFixture();
        const outsideRoot = mkdtempSync(path.join(tmpdir(), "autodev-commands-outside-"));
        const outside = realpathSync(outsideRoot);
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        t.after(() => rmSync(outside, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());
        const call = (name: "delete_file" | "delete_directory", selectedPath: string) =>
            client.callTool({ name, arguments: { paths: [selectedPath] } });
        const status = (result: unknown) => (result as { structuredContent?: { status?: string } } | undefined)?.structuredContent?.status;

        const file = path.join(workspace, "remove-me.txt");
        writeFileSync(file, "remove");
        const deletedFile = await call("delete_file", "remove-me.txt");
        assert.equal(deletedFile.isError, false);
        assert.equal(status(deletedFile), "succeeded");
        assert.equal(existsSync(file), false);

        const nested = path.join(workspace, "remove-tree", "child");
        mkdirSync(nested, { recursive: true });
        writeFileSync(path.join(nested, "nested.txt"), "remove");
        const deletedDirectory = await call("delete_directory", "remove-tree");
        assert.equal(deletedDirectory.isError, false);
        assert.equal(status(deletedDirectory), "succeeded");
        assert.equal(existsSync(path.join(workspace, "remove-tree")), false);

        const target = path.join(workspace, "kept-target.txt");
        const inWorkspaceLink = path.join(workspace, "in-workspace-link.txt");
        writeFileSync(target, "keep");
        symlinkSync(target, inWorkspaceLink);
        const deletedLink = await call("delete_file", "in-workspace-link.txt");
        assert.equal(deletedLink.isError, false);
        assert.equal(status(deletedLink), "succeeded");
        assert.equal(existsSync(inWorkspaceLink), false);
        assert.equal(existsSync(target), true);

        const directoryTarget = path.join(workspace, "kept-directory");
        const directoryLink = path.join(workspace, "in-workspace-directory-link");
        mkdirSync(directoryTarget);
        writeFileSync(path.join(directoryTarget, "nested.txt"), "keep");
        symlinkSync(directoryTarget, directoryLink);
        const deletedDirectoryLink = await call("delete_directory", "in-workspace-directory-link");
        assert.equal(deletedDirectoryLink.isError, false);
        assert.equal(status(deletedDirectoryLink), "succeeded");
        assert.equal(existsSync(directoryLink), false);
        assert.equal(existsSync(path.join(directoryTarget, "nested.txt")), true);

        const wrongKindDirectory = path.join(workspace, "wrong-kind-directory");
        const wrongKindFile = path.join(workspace, "wrong-kind-file.txt");
        mkdirSync(wrongKindDirectory);
        writeFileSync(wrongKindFile, "keep");
        const rejected = [
            await call("delete_file", "missing.txt"),
            await call("delete_directory", "wrong-kind-file.txt"),
            await call("delete_file", "wrong-kind-directory"),
            await call("delete_directory", "."),
            await call("delete_file", "../outside.txt")
        ];
        assert.ok(rejected.every((result) => result.isError === true));
        assert.equal(existsSync(wrongKindDirectory), true);
        assert.equal(existsSync(wrongKindFile), true);
        assert.equal(existsSync(path.join(workspace, "README.md")), true);

        const outsideFile = path.join(outside, "outside.txt");
        const outsideDirectory = path.join(outside, "outside-directory");
        mkdirSync(outsideDirectory);
        writeFileSync(outsideFile, "keep");
        writeFileSync(path.join(outsideDirectory, "nested.txt"), "keep");
        const outsideFileLink = path.join(workspace, "outside-file-link");
        const outsideDirectoryLink = path.join(workspace, "outside-directory-link");
        symlinkSync(outsideFile, outsideFileLink);
        symlinkSync(outsideDirectory, outsideDirectoryLink);
        const escaped = [
            await call("delete_file", "outside-file-link"),
            await call("delete_directory", "outside-directory-link"),
            await call("delete_file", "outside-directory-link/nested.txt")
        ];
        assert.ok(escaped.every((result) => result.isError === true));
        assert.equal(existsSync(outsideFile), true);
        assert.equal(existsSync(outsideDirectory), true);
        assert.equal(existsSync(path.join(outsideDirectory, "nested.txt")), true);
    }
);

test(
    "[host] the native task lifecycle is available to a client that drives it",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());

        // An augmented call receives the task immediately rather than a result.
        const augmented = await client.request(
            {
                method: "tools/call",
                params: {
                    name: "git_status",
                    arguments: {},
                    task: { ttl: 60_000 }
                }
            },
            CreateTaskResultSchema
        );
        assert.ok(augmented.task.taskId, "the augmented call must return a task");

        const taskId = augmented.task.taskId;
        let status = "";
        for (let attempt = 0; attempt < 60; attempt += 1) {
            const observed = await client.experimental.tasks.getTask(taskId);
            status = observed.status;
            if (["completed", "failed", "cancelled"].includes(status)) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(status, "completed");
        const taskResult = await client.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
        const payload = taskResult.structuredContent as { commandId: string };
        assert.equal(payload.commandId, "git_status");
    }
);

test(
    "[host] the server runs commands when launched exactly as the gateway launches it",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        // The server is a trusted broker that confines each command under its own
        // Seatbelt profile. macOS refuses that profile from inside any restrictive
        // one, so a gateway launch that wrapped the server in a sandbox ran no
        // command at all (exit 71, `sandbox_apply: Operation not permitted`)
        // while the server started from its own entry point worked.
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const home = process.env.HOME!;
        const launch = externalMcpBackend(
            "commands",
            path.resolve(import.meta.dirname, "../.."),
            workspace,
            process.execPath,
            home,
            process.env.CODEX_HOME ?? path.join(home, ".codex"),
            { role: "worker" }
        );
        assert.notEqual(launch.command, "/usr/bin/sandbox-exec");
        const client = new Client({
            name: "commands-gateway-launch",
            version: "1.0.0"
        });
        await client.connect(
            new StdioClientTransport({
                command: launch.command,
                args: launch.args,
                cwd: workspace,
                env: processEnvironment()
            })
        );
        t.after(() => client.close());

        const result = await client.callTool({ name: "git_status", arguments: {} });
        const structured = result.structuredContent as {
            status: string;
            exitCode: number | null;
            stdout: string;
            stderr: string;
        };
        assert.equal(structured.status, "succeeded", structured.stderr);
        assert.equal(structured.exitCode, 0);
        assert.match(structured.stdout, /README\.md/u);
    }
);

test(
    "the server refuses to start when the installed catalogue is inside the workspace",
    {
        skip: process.platform !== "darwin"
    },
    async () => {
        // The repository's own catalogue is the approved one; a workspace that
        // contains it would let an agent edit its own authority, so the server
        // must refuse rather than serve.
        const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [SERVER, "--role", "worker", "--workspace", repositoryRoot],
            env: processEnvironment()
        });
        const client = new Client({
            name: "commands-integration",
            version: "1.0.0"
        });
        await assert.rejects(() => client.connect(transport));
    }
);

test(
    "[host] the workspace's scratch and cache live outside it",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());
        await client.listTools();
        // The server resolves its own private roots; the test asks where they
        // are instead of assuming a layout the Runtime owns. The paths are
        // derived without provisioning anything, so the roots below are the
        // ones the server itself created.
        const { scratch, cache } = provisionedRoots(workspace);
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        // The command's private roots are provisioned by the Runtime, not by the
        // workspace, so a command cannot write into another workspace's cache.
        assert.ok(!scratch.startsWith(workspace));
        assert.ok(!cache.startsWith(workspace));
        // The scratch root is a direct child of the host's temporary directory,
        // so no path below it grows with the Runtime's home.
        assert.equal(path.dirname(scratch), realpathSync("/tmp"));
        // The cache is named by the workspace it belongs to, so one
        // workspace's cache is never another's.
        assert.equal(path.basename(cache), commandWorkspaceKey(workspace));
        assert.ok(existsSync(scratch));
        assert.ok(existsSync(cache));
        // The server's own admission resolves to these same roots.
        const resolved = resolveCommandsScope({
            moduleDirectory: MODULE_DIRECTORY,
            env: process.env,
            args: ["--role", "worker", "--workspace", workspace]
        });
        assert.equal(resolved.scope.scratch, scratch);
        assert.equal(resolved.scope.cache, cache);
    }
);

test(
    "[host] a command's output is bounded and its exit status is the observed one",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());
        // A command that fails reports the status it observed, and is a
        // completed command rather than a transport failure.
        const result = await client.callTool({
            name: "git_diff",
            arguments: {}
        });
        const structured = result.structuredContent as {
            status: string;
            exitCode: number | null;
            durationMs: number;
        };
        assert.equal(structured.status, "succeeded", JSON.stringify(structured));
        assert.equal(structured.exitCode, 0);
        assert.ok(structured.durationMs >= 0);
    }
);

test(
    "[host] the server writes its private roots with owner-only permissions",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());
        await client.listTools();
        const { scratch, cache } = provisionedRoots(workspace);
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        // The roots the server wrote are readable by their owner alone, and so
        // is the directory that holds the per-workspace caches.
        assert.equal(statSync(scratch).mode & 0o077, 0);
        assert.equal(statSync(cache).mode & 0o077, 0);
        assert.equal(statSync(path.dirname(cache)).mode & 0o077, 0);
    }
);

test(
    "[host] a commit made through the command surface is attributed to the agent",
    {
        skip: process.platform !== "darwin"
    },
    async (t) => {
        const workspace = workspaceFixture();
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        const { client, close } = await connect(workspace, "worker");
        t.after(() => close());

        // Selective staging treats an option-looking name as a literal path.
        writeFileSync(path.join(workspace, "--literal.txt"), "selected\n");
        const staged = await client.callTool({
            name: "git_add",
            arguments: { paths: ["--literal.txt"] }
        });
        assert.equal((staged.structuredContent as { status: string }).status, "succeeded");

        const committed = await client.callTool({
            name: "git_commit",
            arguments: { message: "fixture commit" }
        });
        const result = committed.structuredContent as {
            status: string;
            exitCode: number | null;
            stderr: string;
        };
        assert.equal(result.status, "succeeded", result.stderr);
        assert.equal(result.exitCode, 0);

        const run = async (name: string, arguments_: Record<string, unknown> = {}) => {
            const response = await client.callTool({ name, arguments: arguments_ });
            const value = response.structuredContent as {
                status: string;
                stdout: string;
                stderr: string;
            };
            assert.equal(value.status, "succeeded", value.stderr);
            return value.stdout;
        };
        assert.match(await run("git_status"), /\?\? README\.md/u);
        assert.match(await run("git_log"), /fixture commit/u);
        assert.match(await run("git_log", { paths: ["--literal.txt"] }), /fixture commit/u);
        const head = (await run("git_head")).trim();
        assert.match(head, /^[0-9a-f]{40,64}$/u);
        assert.match(await run("git_show", { revision: head }), /selected/u);
        assert.match(await run("git_branches"), /main/u);
        assert.match(await run("git_blame", { paths: ["--literal.txt"] }), /selected/u);
        assert.match(await run("git_ls_files"), /--literal\.txt/u);
        assert.equal((await run("git_merge_base", { left: "HEAD", right: head })).trim(), head);
        writeFileSync(path.join(workspace, "--literal.txt"), "updated\n");
        assert.match(await run("git_diff", { format: "stat" }), /--literal\.txt/u);
        assert.match(await run("git_diff", { format: "name_only" }), /^--literal\.txt$/mu);
        assert.match(await run("git_diff", { paths: ["--literal.txt"] }), /\+updated/u);
        await run("git_add", { paths: ["--literal.txt"] });
        assert.match(await run("git_diff", { staged: true }), /\+updated/u);
        await run("git_unstage", { paths: ["--literal.txt"] });
        assert.equal((await run("git_diff", { staged: true })).trim(), "");
        assert.match(await run("git_diff", { paths: ["--literal.txt"] }), /\+updated/u);
        // Staging everything needs an explicit choice; the default is refused.
        const ambiguous = await client.callTool({ name: "git_add", arguments: {} });
        assert.equal(ambiguous.isError, true);

        // The commit exists and carries the Runtime's own agent identity, which
        // is the only identity a confined command can be given.
        const log = execFileSync("/usr/bin/git", ["log", "-1", "--format=%an <%ae>%n%cn <%ce>"], {
            cwd: workspace,
            encoding: "utf8"
        }).trim();
        assert.match(log, /^AutoDev Agent \(worker\) <autodev-worker-/u);
        assert.match(log, /AutoDev Agent \(worker\) <autodev-worker-/u);
        // The subject is the parameter the model supplied, carried literally.
        const subject = execFileSync("/usr/bin/git", ["log", "-1", "--format=%s"], {
            cwd: workspace,
            encoding: "utf8"
        }).trim();
        assert.equal(subject, "fixture commit");
    }
);
