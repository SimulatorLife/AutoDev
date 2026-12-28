import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, rmdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { admitExternalWorkspace, revokeExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import {
    ExternalWorkspaceAdmissionError,
    readExternalWorkspaceState,
    recordPendingExternalAdmission,
    resolveExternalWorkspaceGrant
} from "../src/mcp/external-workspace-state.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { externalWorkspacesStorePath } from "./support/external-workspace-store.ts";

const FIRST = "1234567890abcdef12345678";
const SECOND = "abcdef1234567890abcdef12";
const ROLE = "orchestrator";

test("contended external admission mutations cannot overwrite or resurrect a binding", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-external-lock-"));
    const home = path.join(root.path, "home");
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    mkdirSync(workspace, { recursive: true });
    ensureLocalAdmission(codexHome);
    const keys = readLocalAdmission(codexHome);
    assert.ok(keys);
    const options = {
        codexHome,
        env: { HOME: home, CODEX_HOME: codexHome },
        conversationKey: FIRST,
        role: ROLE,
        workspace,
        admittedBy: "test"
    };
    const initial = admitExternalWorkspace(options);
    assert.equal(initial.binding.workspace, realpathSync(workspace));
    assert.ok(resolveExternalWorkspaceGrant(codexHome, keys.secret, options));

    // Represent the lock held by another process (or an unsettled writer).
    const lock = externalWorkspacesStorePath(codexHome) + ".lock";
    mkdirSync(lock, { mode: 0o700 });
    const before = readExternalWorkspaceState(codexHome);
    assert.throws(
        () => revokeExternalWorkspace(options),
        (error) => error instanceof ExternalWorkspaceAdmissionError && error.code === "revision_mismatch"
    );
    assert.throws(
        () => admitExternalWorkspace({ ...options, conversationKey: SECOND }),
        (error) => error instanceof ExternalWorkspaceAdmissionError && error.code === "revision_mismatch"
    );
    recordPendingExternalAdmission(codexHome, {
        conversationKey: SECOND,
        role: ROLE
    });
    assert.deepEqual(readExternalWorkspaceState(codexHome), before);
    assert.equal(resolveExternalWorkspaceGrant(codexHome, keys.secret, options), null);

    rmdirSync(lock);
    assert.ok(resolveExternalWorkspaceGrant(codexHome, keys.secret, options));
    const revoked = revokeExternalWorkspace(options);
    assert.ok(revoked.revoked);
    recordPendingExternalAdmission(codexHome, {
        conversationKey: SECOND,
        role: ROLE
    });
    assert.equal(resolveExternalWorkspaceGrant(codexHome, keys.secret, options), null);
    const final = readExternalWorkspaceState(codexHome);
    assert.deepEqual(final.bindings, []);
    assert.equal(final.pending[0]?.conversationKey, SECOND);
    assert.equal(existsSync(lock), false);
});

test("a replaced workspace symlink does not transfer its authorization", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-external-path-"));
    const home = root.path;
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "project");
    const other = path.join(home, "other");
    mkdirSync(workspace);
    mkdirSync(other);
    ensureLocalAdmission(codexHome);
    const keys = readLocalAdmission(codexHome);
    assert.ok(keys);
    const options = {
        codexHome,
        env: { HOME: home, CODEX_HOME: codexHome },
        conversationKey: FIRST,
        role: ROLE,
        workspace,
        admittedBy: "test"
    };
    admitExternalWorkspace(options);
    assert.ok(resolveExternalWorkspaceGrant(codexHome, keys.secret, options));
    renameSync(workspace, path.join(home, "moved-project"));
    symlinkSync(other, workspace, "dir");
    assert.equal(resolveExternalWorkspaceGrant(codexHome, keys.secret, options), null);
});

test("a failed mutation releases the external writer lock", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-external-lock-"));
    const home = root.path;
    const codexHome = path.join(home, ".codex");
    ensureLocalAdmission(codexHome);
    assert.throws(
        () =>
            admitExternalWorkspace({
                codexHome,
                env: { HOME: home, CODEX_HOME: codexHome },
                conversationKey: FIRST,
                role: ROLE,
                workspace: home,
                admittedBy: "test"
            }),
        (error) => error instanceof ExternalWorkspaceAdmissionError && error.code === "workspace_refused"
    );
    assert.equal(existsSync(externalWorkspacesStorePath(codexHome) + ".lock"), false);
});
