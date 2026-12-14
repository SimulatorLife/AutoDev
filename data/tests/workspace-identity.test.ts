import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveWorkspaceIdentity } from "../src/workspaces/workspace-identity.ts";

const unavailableCatalog = {
    status: "unavailable" as const,
    workspaces: [],
    revision: null
};

function workspaceEntry(id: string, localPath: string) {
    return {
        id,
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        kind: "local" as const,
        localPath
    };
}

test("a registered repository path resolves from the workspace catalog before its remote", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    try {
        mkdirSync(path.join(root, ".git"));
        mkdirSync(path.join(root, "src"), { recursive: true });
        writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/remote.git\n');

        const identity = resolveWorkspaceIdentity(path.join(root, "src"), {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("registered/catalog", root)],
                revision: null
            }
        });

        assert.deepEqual(identity, { workspaceId: "registered/catalog", repositoryRoot: realpathSync(root) });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an unavailable catalog still resolves a repository's Git remote identity", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-remote-"));
    try {
        mkdirSync(path.join(root, ".git"));
        const nested = path.join(root, "src", "runtime");
        mkdirSync(nested, { recursive: true });
        writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/telemetry-fixture.git\n');

        assert.deepEqual(resolveWorkspaceIdentity(nested, { workspaceCatalog: unavailableCatalog }), {
            workspaceId: "acme/telemetry-fixture",
            repositoryRoot: realpathSync(root)
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("nested local registrations resolve to the deepest containing workspace", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-nested-workspace-"));
    try {
        const outer = path.join(root, "projects");
        const inner = path.join(outer, "game");
        const nested = path.join(inner, "src");
        mkdirSync(nested, { recursive: true });

        const identity = resolveWorkspaceIdentity(nested, {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("local/outer", outer), workspaceEntry("local/game", inner)],
                revision: null
            }
        });

        assert.equal(identity.workspaceId, "local/game");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
