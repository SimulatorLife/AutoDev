import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { workspaceTelemetryKey } from "../src/telemetry/otel-resource-context.ts";

const unavailableCatalog = {
    status: "unavailable" as const,
    workspaces: [],
    revision: null
};

test("a nested working directory resolves to its repository remote identity", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    try {
        mkdirSync(path.join(workspace, ".git"));
        const nested = path.join(workspace, "src", "runtime");
        mkdirSync(nested, { recursive: true });
        writeFileSync(
            path.join(workspace, ".git", "config"),
            '[core]\n\trepositoryformatversion = 0\n\n[remote "origin"]\n\turl = https://github.com/acme/telemetry-fixture.git\n'
        );

        assert.equal(workspaceTelemetryKey(nested, { workspaceCatalog: unavailableCatalog }), "acme/telemetry-fixture");
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("a registered local workspace owns nested paths without a repository remote", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-local-workspace-"));
    try {
        const nested = path.join(workspace, "src");
        mkdirSync(nested);
        const catalog = {
            status: "valid" as const,
            workspaces: [
                {
                    id: "local/telemetry-fixture",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    kind: "local" as const,
                    localPath: workspace
                }
            ],
            revision: null
        };

        assert.equal(workspaceTelemetryKey(nested, { workspaceCatalog: catalog }), "local/telemetry-fixture");
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("telemetry uses a bounded directory label when no canonical workspace ID is available", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-unregistered-workspace-"));
    mkdirSync(path.join(workspace, ".git"));
    try {
        assert.equal(workspaceTelemetryKey(workspace, { workspaceCatalog: unavailableCatalog }), path.basename(workspace));
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});
