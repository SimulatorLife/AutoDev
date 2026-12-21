import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import type { WorkspacePlaytestingGrant } from "@simulatorlife/autodev-core";

import {
    WorkspacePlaytestingGrantConflictError,
    WorkspacePlaytestingGrantRepository,
    WorkspacePlaytestingGrantStoreError
} from "../../src/workspaces/playtesting-grant-repository.ts";

function temporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

const WORKSPACE = "owner/game";
const REVOCATION = { revokedAt: "2026-10-16T12:30:00.000Z", revokedBy: "operator-2", revocationReason: "Stop browser access" };

function temporaryRoot(context: TestContext): string {
    const root = temporaryDirectory("autodev-playtesting-grants-");
    context.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

function grant(overrides: Partial<WorkspacePlaytestingGrant> = {}): WorkspacePlaytestingGrant {
    return {
        schema: "autodev-workspace-playtesting-grant-v1",
        workspaceId: WORKSPACE,
        revision: 1,
        grantId: "grant-1",
        limits: {
            episodeCount: 2,
            wallTimeMs: 120_000,
            inputsPerEpisode: 80,
            toolCallsPerEpisode: 400,
            modelCostUsdCentsPerEpisode: 200,
            artifactBytesPerEpisode: 64 * 1024 * 1024,
            launchAttemptsPerEpisode: 3
        },
        inputKinds: ["keyboard", "pointer"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        approvedAt: "2026-10-16T12:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null,
        ...overrides
    };
}

function workspaceDirectory(root: string, workspaceId = WORKSPACE): string {
    return path.join(root, createHash("sha256").update(workspaceId).digest("hex"));
}

test("a workspace holds one owner-only grant whose revision fences every change", (context) => {
    const root = temporaryRoot(context);
    const repository = new WorkspacePlaytestingGrantRepository(root);
    assert.equal(repository.read(WORKSPACE), null);

    const first = repository.approve(grant(), null);
    assert.equal(first.revision, 1);
    assert.deepEqual(repository.read(WORKSPACE), first);
    assert.equal(repository.read("owner/other"), null);
    assert.equal(lstatSync(root).mode & 0o777, 0o700);
    assert.equal(lstatSync(workspaceDirectory(root)).mode & 0o777, 0o700);
    const file = path.join(workspaceDirectory(root), "grant.json");
    assert.equal(lstatSync(file).mode & 0o777, 0o600);

    // A grant in force is never replaced in place, at any revision.
    for (const expectedRevision of [null, 1, 9]) {
        assert.throws(() => repository.approve(grant({ grantId: "grant-2" }), expectedRevision), WorkspacePlaytestingGrantConflictError);
    }
    for (const identity of [
        { workspaceId: WORKSPACE, grantId: "grant-1", expectedRevision: 9 },
        { workspaceId: WORKSPACE, grantId: "grant-other", expectedRevision: 1 },
        { workspaceId: "owner/other", grantId: "grant-1", expectedRevision: 1 }
    ]) {
        assert.throws(() => repository.revoke(identity, REVOCATION), WorkspacePlaytestingGrantConflictError);
    }
    assert.deepEqual(repository.read(WORKSPACE), first);

    const revoked = repository.revoke({ workspaceId: WORKSPACE, grantId: "grant-1", expectedRevision: 1 }, REVOCATION);
    assert.deepEqual(revoked, { ...first, ...REVOCATION, revision: 2 });
    assert.deepEqual(repository.read(WORKSPACE), revoked);
    assert.throws(
        () => repository.revoke({ workspaceId: WORKSPACE, grantId: "grant-1", expectedRevision: 2 }, REVOCATION),
        WorkspacePlaytestingGrantConflictError
    );

    assert.throws(() => repository.approve(grant({ grantId: "grant-2" }), 1), WorkspacePlaytestingGrantConflictError);
    const replacement = repository.approve(grant({ grantId: "grant-2" }), 2);
    assert.equal(replacement.revision, 3);
    assert.equal(replacement.revokedAt, null);
});

test("a grant store fails closed on linked, foreign, malformed and moved records", (context) => {
    const root = temporaryRoot(context);
    const outside = temporaryRoot(context);
    const repository = new WorkspacePlaytestingGrantRepository(root);
    repository.approve(grant(), null);
    const record = path.join(workspaceDirectory(root), "grant.json");
    const stored = readFileSync(record, "utf8");

    writeFileSync(path.join(outside, "grant.json"), stored);
    rmSync(record);
    symlinkSync(path.join(outside, "grant.json"), record);
    assert.throws(() => repository.read(WORKSPACE), WorkspacePlaytestingGrantStoreError);

    rmSync(record);
    for (const content of ["{bad", JSON.stringify({ ...grant(), limits: {} }), JSON.stringify({ ...grant(), extra: true })]) {
        writeFileSync(record, content);
        assert.throws(() => repository.read(WORKSPACE), WorkspacePlaytestingGrantStoreError);
        assert.throws(() => repository.approve(grant(), null), WorkspacePlaytestingGrantStoreError);
    }

    writeFileSync(record, stored);
    renameSync(workspaceDirectory(root), workspaceDirectory(root, "owner/other"));
    assert.throws(() => repository.read("owner/other"), /does not match its workspace/u);
});

test("a grant directory that is a link is refused for reads and writes, and no foreign path is written", (context) => {
    const root = temporaryRoot(context);
    const outside = temporaryRoot(context);
    symlinkSync(outside, workspaceDirectory(root));
    const repository = new WorkspacePlaytestingGrantRepository(root);

    assert.throws(() => repository.read(WORKSPACE), WorkspacePlaytestingGrantStoreError);
    assert.throws(() => repository.approve(grant(), null), WorkspacePlaytestingGrantStoreError);
    assert.deepEqual(readdirSync(outside), []);
    for (const workspaceId of ["../escape/x", "game", "owner/a b"]) assert.throws(() => repository.read(workspaceId), TypeError);
});
