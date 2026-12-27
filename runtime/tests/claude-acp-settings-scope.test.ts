import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { temporaryDirectory } from "./support/temporary-directory.ts";

const adapterRoot = path.dirname(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"));

/**
Exercise the pinned adapter's actual settings merge engine in a separate
process with a private fixture home. Neither the workspace nor user files
are real operator settings. No Claude CLI, provider request or hook runs.
*/
test("Claude ACP settings manager uses the native query's filesystem setting sources", { timeout: 30_000 }, (t) => {
    const root = temporaryDirectory(t, "ad-claude-settings-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "workspace");
    const configDirectory = path.join(home, ".claude");
    mkdirSync(configDirectory, { recursive: true });
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    const user = path.join(configDirectory, "settings.json");
    const project = path.join(cwd, ".claude", "settings.json");
    const local = path.join(cwd, ".claude", "settings.local.json");
    writeFileSync(user, JSON.stringify({ env: { AUTODEV_FIXTURE_USER: "user" }, permissions: { defaultMode: "default" } }));
    writeFileSync(project, JSON.stringify({ env: { AUTODEV_FIXTURE_PROJECT: "project" }, modelOverrides: { "claude-opus-4-8": "project" } }));
    writeFileSync(local, JSON.stringify({ env: { AUTODEV_FIXTURE_LOCAL: "local" }, permissions: { defaultMode: "acceptEdits" } }));
    const probe = `
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
const [moduleUrl,cwd,user,project,local] = process.argv.slice(1);
const { SettingsManager } = await import(moduleUrl);
const logger = { log(){}, error(){} };
const assertSources = async (settingSources, expected) => {
    const manager = new SettingsManager(cwd, { settingSources, logger });
    await manager.initialize();
    try {
        const settings = manager.getSettings();
        assert.equal(settings.env?.AUTODEV_FIXTURE_USER, expected.includes("user") ? "user" : undefined);
        assert.equal(settings.env?.AUTODEV_FIXTURE_PROJECT, expected.includes("project") ? "project" : undefined);
        assert.equal(settings.env?.AUTODEV_FIXTURE_LOCAL, expected.includes("local") ? "local" : undefined);
        assert.equal(settings.modelOverrides?.["claude-opus-4-8"], expected.includes("project") ? "project" : undefined);
        const watched = manager.getWatchedPaths();
        assert.equal(watched.includes(user), expected.includes("user"));
        assert.equal(watched.includes(project), expected.includes("project"));
        assert.equal(watched.includes(local), expected.includes("local"));
        // A subsequent reload cannot reintroduce excluded workspace sources.
        if (settingSources?.length === 1 && settingSources[0] === "user") {
            writeFileSync(local, JSON.stringify({env:{AUTODEV_FIXTURE_LOCAL:"changed"}}));
            await manager.load();
            assert.equal(manager.getSettings().env?.AUTODEV_FIXTURE_LOCAL, undefined);
            writeFileSync(local, JSON.stringify({env:{AUTODEV_FIXTURE_LOCAL:"local"}}));
        }
    } finally { manager.dispose(); }
};
await assertSources(["user"],["user"]);
await assertSources([],[]);
await assertSources(undefined,["user","project","local"]);
`;
    const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", probe, pathToFileURL(path.join(adapterRoot, "dist/settings.js")).href, cwd, user, project, local],
        {
            cwd,
            timeout: 25_000,
            encoding: "utf8",
            env: {
                HOME: home,
                USERPROFILE: home,
                CLAUDE_CONFIG_DIR: configDirectory,
                ...(process.platform === "win32" && {
                    SystemRoot: process.env.SystemRoot,
                    PATH: process.env.PATH
                })
            }
        }
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
});
