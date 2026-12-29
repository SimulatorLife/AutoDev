import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { externalMcpBackend, observeGoalFilesystemPaths } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { filesystemMcpServer, localFilesystemReadOnlyDirectories } from "../src/mcp/filesystem-server.ts";
import { filesystemDirectoryArguments } from "../src/mcp/launcher.ts";

const LAUNCHER = fileURLToPath(new URL("../src/mcp/launcher.ts", import.meta.url));

test("a host without Seatbelt cannot supply goal filesystem observations", { skip: process.platform === "darwin" }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "fs-observation-"));
    writeFileSync(path.join(root.path, "file.txt"), "fixture");
    assert.equal(await observeGoalFilesystemPaths(root.path, ["file.txt"]), null);
});

test("a bridge's filesystem server runs the typed launcher, scoped to the turn", () => {
    const writable = filesystemMcpServer({ workspace: "/work/repo", readOnly: false, codexHome: "/codex", userHome: "/home/user" });
    assert.equal(writable.command, process.execPath);
    assert.deepEqual(writable.args, [LAUNCHER, "filesystem"]);
    assert.equal(writable.env.AUTODEV_MCP_WORKSPACE, "/work/repo");
    assert.equal(writable.env.CODEX_HOME, "/codex");
    assert.equal(writable.env.HOME, "/home/user");
    assert.equal(writable.env.AUTODEV_MCP_READ_ONLY, undefined);

    const readOnly = filesystemMcpServer({ workspace: "/work/repo", readOnly: true });
    assert.equal(readOnly.env.AUTODEV_MCP_READ_ONLY, "1");
});

test("a relative workspace is refused rather than resolved against the bridge's own directory", () => {
    assert.throws(() => filesystemMcpServer({ workspace: "repo", readOnly: false }), /needs an absolute workspace/);
});

test("a Runtime generation reads provider directories from its bundled policy", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "fs-policy-"));
    const runtimeSource = path.join(root.path, "release");
    const home = realpathSync(root.path);
    const plans = path.join(home, ".claude", "plans");
    const attachments = path.join(home, ".codex", "attachments");
    const gatewayLogs = path.join(home, ".codex", "mcp-gateway", "logs");
    const alternateCodexHome = path.join(home, "codex-home");
    const alternateAttachments = path.join(alternateCodexHome, "attachments");
    const alternateGatewayLogs = path.join(alternateCodexHome, "mcp-gateway", "logs");
    mkdirSync(path.join(runtimeSource, ".rulesync"), { recursive: true });
    mkdirSync(plans, { recursive: true });
    mkdirSync(attachments, { recursive: true });
    mkdirSync(gatewayLogs, { recursive: true });
    mkdirSync(alternateAttachments, { recursive: true });
    mkdirSync(alternateGatewayLogs, { recursive: true });
    mkdirSync(path.join(home, ".agy"));
    symlinkSync(plans, path.join(home, ".agy", "skills"));
    writeFileSync(
        path.join(runtimeSource, ".rulesync", "permissions.jsonc"),
        JSON.stringify({
            "autodev-filesystem": {
                localReadOnlyDirectories: [
                    "~/.claude/plans",
                    "~/.agy/skills",
                    "~/.minimax/plans",
                    "~/.codex/attachments",
                    "~/.codex/mcp-gateway/logs"
                ]
            }
        })
    );
    assert.deepEqual(localFilesystemReadOnlyDirectories(runtimeSource, home), [plans, attachments, gatewayLogs]);
    assert.deepEqual(localFilesystemReadOnlyDirectories(runtimeSource, home, alternateCodexHome), [
        plans,
        alternateAttachments,
        alternateGatewayLogs
    ]);
});

test(
    "[host] the local gateway filesystem backend reads only approved provider roots and gateway logs",
    { skip: process.platform !== "darwin" },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "fs-provider-"));
        const repository = fileURLToPath(new URL("../../", import.meta.url));
        const physicalRoot = realpathSync(root.path);
        const workspace = path.join(physicalRoot, "work");
        const home = path.join(physicalRoot, "home");
        const plans = path.join(home, ".claude", "plans");
        const codexHome = path.join(home, ".codex");
        const attachments = path.join(codexHome, "attachments");
        const gateway = path.join(codexHome, "mcp-gateway");
        const gatewayLogs = path.join(gateway, "logs");
        mkdirSync(workspace);
        mkdirSync(plans, { recursive: true });
        mkdirSync(attachments, { recursive: true });
        mkdirSync(gatewayLogs, { recursive: true });
        const allowed = path.join(plans, "plan.md");
        const denied = path.join(home, ".claude", "credentials.json");
        const link = path.join(plans, "redirect.md");
        const gatewayLog = path.join(gatewayLogs, "stderr.log");
        const gatewayKey = path.join(gateway, "supergateway.key");
        const gatewayLink = path.join(gatewayLogs, "redirect.log");
        const attachment = path.join(attachments, "pasted-text.txt");
        const codexAuth = path.join(codexHome, "auth.json");
        const attachmentLink = path.join(attachments, "redirect.txt");
        writeFileSync(allowed, "fixture plan");
        writeFileSync(denied, "fixture credentials");
        writeFileSync(gatewayLog, "fixture gateway stderr");
        writeFileSync(gatewayKey, "fixture gateway key");
        writeFileSync(attachment, "fixture user attachment");
        writeFileSync(codexAuth, "fixture Codex auth");
        symlinkSync(denied, link);
        symlinkSync(gatewayKey, gatewayLink);
        symlinkSync(codexAuth, attachmentLink);

        for (const surface of ["local", "external"] as const) {
            const backend = externalMcpBackend("filesystem", repository, workspace, process.execPath, home, undefined, { surface, skillRoots: [] });
            const client = new Client({ name: "filesystem-policy-test", version: "1.0.0" });
            const transport = new StdioClientTransport(backend);
            try {
                await client.connect(transport);
                const read = await client.callTool({ name: "read_text_file", arguments: { path: allowed } });
                assert.equal(read.isError === true, surface === "external", JSON.stringify(read));
                const outside = await client.callTool({ name: "read_text_file", arguments: { path: denied } });
                assert.equal(outside.isError, true);
                const redirected = await client.callTool({ name: "read_text_file", arguments: { path: link } });
                assert.equal(redirected.isError, true);
                const log = await client.callTool({ name: "read_text_file", arguments: { path: gatewayLog } });
                assert.equal(log.isError === true, surface === "external", JSON.stringify(log));
                if (surface === "local") {
                    const logContent = Array.isArray(log.content) ? log.content : [];
                    assert.ok(
                        logContent.some(
                            (item: unknown) =>
                                typeof item === "object" &&
                                item !== null &&
                                "type" in item &&
                                item.type === "text" &&
                                "text" in item &&
                                typeof item.text === "string" &&
                                item.text.includes("fixture gateway stderr")
                        ),
                        "the local filesystem surface reads the gateway log content"
                    );
                }
                const attachmentRead = await client.callTool({ name: "read_text_file", arguments: { path: attachment } });
                assert.equal(attachmentRead.isError === true, surface === "external", JSON.stringify(attachmentRead));
                if (surface === "local") {
                    const content = Array.isArray(attachmentRead.content) ? attachmentRead.content : [];
                    assert.ok(
                        content.some(
                            (item: unknown) =>
                                typeof item === "object" &&
                                item !== null &&
                                "type" in item &&
                                item.type === "text" &&
                                "text" in item &&
                                typeof item.text === "string" &&
                                item.text.includes("fixture user attachment")
                        ),
                        "the local filesystem surface reads user-provided attachments"
                    );
                }
                const outsideCodex = await client.callTool({ name: "read_text_file", arguments: { path: codexAuth } });
                assert.equal(outsideCodex.isError, true);
                const redirectedAttachment = await client.callTool({ name: "read_text_file", arguments: { path: attachmentLink } });
                assert.equal(redirectedAttachment.isError, true);
                const outsideGateway = await client.callTool({ name: "read_text_file", arguments: { path: gatewayKey } });
                assert.equal(outsideGateway.isError, true);
                const gatewayRedirected = await client.callTool({ name: "read_text_file", arguments: { path: gatewayLink } });
                assert.equal(gatewayRedirected.isError, true);
                const write = await client.callTool({ name: "write_file", arguments: { path: allowed, content: "changed" } });
                assert.equal(write.isError, true);
                const writeLog = await client.callTool({ name: "write_file", arguments: { path: gatewayLog, content: "changed" } });
                assert.equal(writeLog.isError, true);
                const writeAttachment = await client.callTool({ name: "write_file", arguments: { path: attachment, content: "changed" } });
                assert.equal(writeAttachment.isError, true);
            } finally {
                await client.close();
            }
        }
    }
);

test("skill roots outside the workspace are read-only directories; ones inside it stay with the workspace", () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "fs-dirs-"));
    const root = realpathSync(temporary);
    const savedHome = process.env.HOME;
    try {
        const home = path.join(root, "home");
        const workspace = path.join(root, "work");
        const homeSkills = path.join(home, ".agents", "skills");
        mkdirSync(homeSkills, { recursive: true });
        mkdirSync(path.join(workspace, ".agents", "skills"), { recursive: true });
        process.env.HOME = home;
        const arguments_ = filesystemDirectoryArguments(workspace, workspace);
        assert.equal(arguments_[0], "--confine-roots");
        assert.deepEqual(arguments_.slice(-2), ["--", workspace]);
        const readOnly = arguments_.flatMap((argument, index) => (arguments_[index - 1] === "--read-only-dir" ? [argument] : []));
        assert.ok(readOnly.includes(homeSkills));
        assert.ok(
            readOnly.every((directory) => !directory.startsWith(workspace)),
            "the workspace's own skills stay writable"
        );
    } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        rmSync(root, { recursive: true, force: true });
    }
});

test("Codex attachments and gateway logs are separate read-only MCP roots", () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "fs-gateway-logs-"));
    const root = realpathSync(temporary);
    const savedHome = process.env.HOME;
    try {
        const home = path.join(root, "home");
        const workspace = path.join(root, "work");
        const codexHome = path.join(root, "codex-home");
        const gateway = path.join(codexHome, "mcp-gateway");
        const logs = path.join(gateway, "logs");
        const attachments = path.join(codexHome, "attachments");
        mkdirSync(home, { recursive: true });
        mkdirSync(workspace, { recursive: true });
        mkdirSync(logs, { recursive: true });
        mkdirSync(attachments, { recursive: true });
        process.env.HOME = home;

        const arguments_ = filesystemDirectoryArguments(workspace, workspace, home, codexHome);
        const readOnly = new Set(arguments_.flatMap((argument, index) => (arguments_[index - 1] === "--read-only-dir" ? [argument] : [])));
        assert.ok(readOnly.has(logs));
        assert.ok(readOnly.has(attachments));
        assert.ok(!readOnly.has(gateway));
        assert.ok(!readOnly.has(path.join(home, ".codex")));
        assert.ok(!readOnly.has(path.join(root, "codex-home")));
    } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        rmSync(root, { recursive: true, force: true });
    }
});

test("localFilesystemReadOnlyDirectories allows absent codexHome, rejects dangling codexHome, and omits dangling or redirected provider paths", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "fs-readonly-dangling-"));
    const root = realpathSync(temporary.path);
    const runtimeSource = path.resolve(import.meta.dirname, "..", "src");
    const home = path.join(root, "home");
    const external = path.join(root, "external");
    mkdirSync(home, { recursive: true });
    mkdirSync(external, { recursive: true });

    // Absent codexHome is permitted and yields empty provider directories.
    const absentCodexHome = path.join(root, "absent-codex-home");
    assert.deepEqual(localFilesystemReadOnlyDirectories(runtimeSource, home, absentCodexHome), []);

    // Dangling codexHome fails closed instead of silently falling back to lexical resolution.
    const danglingCodexHome = path.join(root, "dangling-codex-home");
    symlinkSync(path.join(root, "missing-target"), danglingCodexHome);
    assert.throws(
        () => localFilesystemReadOnlyDirectories(runtimeSource, home, danglingCodexHome),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT"
    );

    // Dangling or redirected provider candidates are never admitted; real canonical directories are.
    const codexHome = path.join(root, "codex-home");
    const realLogs = path.join(codexHome, "mcp-gateway", "logs");
    mkdirSync(realLogs, { recursive: true });
    symlinkSync(path.join(root, "missing-attachments"), path.join(codexHome, "attachments"));
    symlinkSync(external, path.join(home, ".claude"));
    const directories = localFilesystemReadOnlyDirectories(runtimeSource, home, codexHome);
    assert.ok(directories.includes(realLogs));
    assert.ok(!directories.includes(path.join(codexHome, "attachments")));
    assert.ok(directories.every((directory) => !directory.includes(".claude") && directory !== external));
});
