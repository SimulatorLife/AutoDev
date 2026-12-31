import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { defaultConsumerConfig } from "@simulatorlife/autodev-core";
import { consumerConfigFilePath, writeConsumerConfig } from "@simulatorlife/autodev-data";

import { configChecks } from "../src/qualification/checks/config.ts";
import type { QualificationContext } from "../src/qualification/types.ts";

function fixture(t: TestContext): { context: QualificationContext; workspacesFile: string } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualify-config-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, "codex");
    const stateHome = path.join(root, "autodev");
    const workspacesFile = path.join(root, "workspaces.json");
    return {
        context: {
            codexHome,
            stateHome,
            home: root,
            repositoryRoot: root,
            environment: { HOME: root, CODEX_HOME: codexHome, AUTODEV_HOME: stateHome, AUTODEV_WORKSPACES_FILE: workspacesFile },
            platform: process.platform,
            generation: "fixture",
            now: () => new Date()
        },
        workspacesFile
    };
}

function checkFor(id: string) {
    const check = configChecks.find((candidate) => candidate.id === id);
    assert.ok(check, `qualification registers a config check named ${id}`);
    return check;
}

test("a missing consumer configuration blocks with the remediation that creates it", async (t) => {
    const { context } = fixture(t);
    const outcome = await checkFor("config.consumer").run(context);
    assert.equal(outcome.status, "blocked");
    assert.match(outcome.detail ?? "", /Consumer config not found/u);
    assert.match(outcome.remediation ?? "", /config init/u);
});

test("a corrupted consumer configuration fails rather than qualifying against defaults", async (t) => {
    const { context } = fixture(t);
    const configPath = consumerConfigFilePath(context.environment, context.home);
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, "{not valid json");
    const outcome = await checkFor("config.consumer").run(context);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail ?? "", /not valid JSON/u);
});

test("a valid consumer configuration passes and reports its revision", async (t) => {
    const { context } = fixture(t);
    const written = writeConsumerConfig(defaultConsumerConfig(), { environment: context.environment, home: context.home });
    const outcome = await checkFor("config.consumer").run(context);
    assert.equal(outcome.status, "passed");
    assert.match(outcome.detail ?? "", new RegExp(`revision ${written.revision}`, "u"));
});

test("a missing workspace catalogue fails rather than being reported as untested", async (t) => {
    const { context } = fixture(t);
    const outcome = await checkFor("config.workspaces").run(context);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail ?? "", /unavailable/u);
});

test("a corrupted workspace catalogue fails with its parse reason", async (t) => {
    const { context, workspacesFile } = fixture(t);
    writeFileSync(workspacesFile, "{not valid json");
    const outcome = await checkFor("config.workspaces").run(context);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail ?? "", /not valid JSON/u);
});

test("a valid workspace catalogue passes and counts how many entries are enabled", async (t) => {
    const { context, workspacesFile } = fixture(t);
    writeFileSync(
        workspacesFile,
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [
                { id: "acme-org/web-app", baseBranch: "main", enabled: true, agentRoles: null },
                { id: "acme-org/archived-app", baseBranch: "main", enabled: false, agentRoles: null }
            ]
        })
    );
    const outcome = await checkFor("config.workspaces").run(context);
    assert.equal(outcome.status, "passed");
    assert.match(outcome.detail ?? "", /2 workspaces \(1 enabled\)/u);
});

test("a missing execution contract fails with the path it expected", async (t) => {
    const { context } = fixture(t);
    const outcome = await checkFor("config.execution-contract").run(context);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail ?? "", /execution contract is missing: .*execution-contract\.json/u);
});

test("an installed execution contract passes", async (t) => {
    const { context } = fixture(t);
    const contractDirectory = path.join(context.codexHome, "config");
    mkdirSync(contractDirectory, { recursive: true });
    writeFileSync(path.join(contractDirectory, "execution-contract.json"), "{}");
    const outcome = await checkFor("config.execution-contract").run(context);
    assert.equal(outcome.status, "passed");
});

test("a goal store that was never created is untested, not failed", async (t) => {
    const { context } = fixture(t);
    const outcome = await checkFor("config.goal-store").run(context);
    assert.equal(outcome.status, "untested");
    assert.match(outcome.detail ?? "", /No goal store has been created/u);
});

test("a created goal store passes", async (t) => {
    const { context } = fixture(t);
    mkdirSync(path.join(context.codexHome, "mcp-gateway", "goals"), { recursive: true });
    const outcome = await checkFor("config.goal-store").run(context);
    assert.equal(outcome.status, "passed");
});
