import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { filesystemMcpServer, localFilesystemReadOnlyDirectories } from "../src/mcp/filesystem-server.ts";
import { filesystemDirectoryArguments } from "../src/mcp/launcher.ts";

const LAUNCHER = fileURLToPath(new URL("../src/mcp/launcher.ts", import.meta.url));

test("a bridge's filesystem server runs the typed launcher, scoped to the turn", () => {
    const writable = filesystemMcpServer({
        workspace: "/work/repo",
        readOnly: false,
        codexHome: "/codex",
        userHome: "/home/user"
    });
    assert.equal(writable.command, process.execPath);
    assert.deepEqual(writable.args, [LAUNCHER, "filesystem"]);
    assert.equal(writable.env.AUTODEV_MCP_WORKSPACE, "/work/repo");
    assert.equal(writable.env.CODEX_HOME, "/codex");
    assert.equal(writable.env.HOME, "/home/user");
    assert.equal(writable.env.AUTODEV_MCP_READ_ONLY, undefined);

    const readOnly = filesystemMcpServer({
        workspace: "/work/repo",
        readOnly: true
    });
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
    mkdirSync(path.join(runtimeSource, ".rulesync"), { recursive: true });
    mkdirSync(plans, { recursive: true });
    mkdirSync(path.join(home, ".agy"));
    symlinkSync(plans, path.join(home, ".agy", "skills"));
    writeFileSync(
        path.join(runtimeSource, ".rulesync", "permissions.jsonc"),
        JSON.stringify({
            "autodev-filesystem": { localReadOnlyDirectories: ["~/.claude/plans", "~/.agy/skills", "~/.minimax/plans"] }
        })
    );
    assert.deepEqual(localFilesystemReadOnlyDirectories(runtimeSource, home), [plans]);
});

test("[host] only the local gateway filesystem backend can read policy provider directories", { skip: process.platform !== "darwin" }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "fs-provider-"));
    const repository = fileURLToPath(new URL("../../", import.meta.url));
    const physicalRoot = realpathSync(root.path);
    const workspace = path.join(physicalRoot, "work");
    const home = path.join(physicalRoot, "home");
    const plans = path.join(home, ".claude", "plans");
    mkdirSync(workspace);
    mkdirSync(plans, { recursive: true });
    const allowed = path.join(plans, "plan.md");
    const denied = path.join(home, ".claude", "credentials.json");
    const link = path.join(plans, "redirect.md");
    writeFileSync(allowed, "fixture plan");
    writeFileSync(denied, "fixture credentials");
    symlinkSync(denied, link);

    for (const surface of ["local", "external"] as const) {
        const backend = externalMcpBackend("filesystem", repository, workspace, process.execPath, home, undefined, {
            surface,
            skillRoots: []
        });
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
            const write = await client.callTool({ name: "write_file", arguments: { path: allowed, content: "changed" } });
            assert.equal(write.isError, true);
        } finally {
            await client.close();
        }
    }
});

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
