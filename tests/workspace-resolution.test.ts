import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    AmbiguousWorkspaceError,
    parseTurnMetadataJson,
    resolveCwd,
    WorkspaceResolutionError
} from "@simulatorlife/autodev-runtime/shared/resolve-workspace";

async function withWorkspace(callback: (workspace: string) => Promise<void>): Promise<void> {
    const workspace = await mkdtemp(path.join(tmpdir(), "autodev-workspace-"));
    try {
        return await callback(workspace);
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
}

test("shared workspace resolver keeps the structured resolution order", async () => {
    await withWorkspace(async (workspace) => {
        assert.equal(resolveCwd({ cwd: workspace }, {}), workspace);
        assert.equal(resolveCwd({ metadata: { project_root: workspace } }, {}), workspace);

        const metadata = JSON.stringify({
            workspaces: {
                [workspace]: { git: { branch: "main" } },
                stale: { cwd: "/does/not/exist" }
            }
        });
        assert.equal(resolveCwd({}, { "x-codex-turn-metadata": metadata }), workspace);
        assert.equal(
            resolveCwd(
                {
                    client_metadata: {
                        "x-codex-turn-metadata": { workspaces: { main: workspace } }
                    }
                },
                {}
            ),
            workspace
        );
    });
});

test("shared workspace resolver preserves explicit override and fails closed", async () => {
    await withWorkspace(async (workspace) => {
        assert.equal(resolveCwd({}, {}, workspace), workspace);
        assert.throws(
            () => resolveCwd({}, {}),
            (error) => error instanceof WorkspaceResolutionError && error.message.includes("refusing to guess a workspace")
        );
    });
});

test("the resolver refuses to let key order pick between real workspaces", async () => {
    await withWorkspace(async (first) => {
        await withWorkspace(async (second) => {
            // Two workspaces that both exist and no statement of which is active.
            // Taking the first made JSON key order decide which repository a coding
            // agent edits -- a turn from one repo could silently land in another.
            const both = (a: string, b: string) => ({
                "x-codex-turn-metadata": JSON.stringify({
                    workspaces: { [a]: { git: {} }, [b]: { git: {} } }
                })
            });
            for (const headers of [both(first, second), both(second, first)]) {
                assert.throws(() => resolveCwd({}, headers), AmbiguousWorkspaceError);
                // It stays a WorkspaceResolutionError, so every bridge's existing
                // catch still turns it into the same 400 rather than a 500.
                assert.throws(() => resolveCwd({}, headers), WorkspaceResolutionError);
            }

            // The documented operator override settles the ambiguity rather than
            // being shadowed by it.
            assert.equal(resolveCwd({}, both(first, second), second), second);

            // Ambiguity among the value path fields is refused the same way, and a
            // single workspace repeated across key and value is not an ambiguity.
            const values: Record<string, string> = {
                "x-codex-turn-metadata": JSON.stringify({
                    workspaces: { a: { cwd: first }, b: { cwd: second } }
                })
            };
            assert.throws(() => resolveCwd({}, values), AmbiguousWorkspaceError);
            const duplicate: Record<string, string> = {
                "x-codex-turn-metadata": JSON.stringify({
                    workspaces: { a: { cwd: first }, b: { path: first } }
                })
            };
            assert.equal(resolveCwd({}, duplicate), first);

            // An explicit top-level cwd still wins outright: the caller said which.
            assert.equal(resolveCwd({ cwd: second }, both(first, second)), second);
        });
    });
});

test("the resolver passes over a workspace that does not exist on this host", async () => {
    await withWorkspace(async (real) => {
        const metadata = JSON.stringify({
            workspaces: {
                "/does/not/exist/on/this/host": { git: {} },
                [real]: { git: {} }
            }
        });
        assert.equal(resolveCwd({}, { "x-codex-turn-metadata": metadata }), real);
    });
});

test("parseTurnMetadataJson accepts only well-formed JSON objects", () => {
    const rawJson = JSON.stringify({ workspaces: { main: "/tmp/ws" } });
    assert.deepEqual(parseTurnMetadataJson(rawJson), {
        workspaces: { main: "/tmp/ws" }
    });
    assert.equal(parseTurnMetadataJson("not json"), null);
    assert.equal(parseTurnMetadataJson("[]"), null);
    assert.equal(parseTurnMetadataJson("42"), null);
    assert.equal(parseTurnMetadataJson('"a string"'), null);
    assert.equal(parseTurnMetadataJson(undefined), null);
    assert.equal(parseTurnMetadataJson(null), null);
    assert.equal(parseTurnMetadataJson(""), null);
});
