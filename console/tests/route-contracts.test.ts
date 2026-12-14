import assert from "node:assert/strict";
import test from "node:test";

import {
    firstQueryValue,
    isProvidersReturnPath,
    isWorkspaceId,
    isWorkspacesReturnPath,
    modelPath,
    providerPath,
    providersPath,
    singleQueryValue,
    workspaceConfigPath,
    workspacePath,
    workspacePlaytestApprovalPath,
    workspaceVisualPlaytestTargetRevocationPath
} from "../src/lib/routes.ts";

test("provider URLs share one canonical builder and constrain return destinations", () => {
    assert.equal(providersPath(), "/providers");
    assert.equal(providersPath("models"), "/providers?tab=models");
    assert.equal(providerPath("acme"), "/providers/acme");
    assert.equal(modelPath("acme", "model/variant"), "/providers/acme/models/model%2Fvariant");

    assert.ok(isProvidersReturnPath("/providers"));
    assert.ok(isProvidersReturnPath("/providers?tab=models"));
    assert.ok(isProvidersReturnPath(providerPath("acme")));
    assert.ok(!isProvidersReturnPath("/workspaces"));
    assert.ok(!isProvidersReturnPath("/providers?tab=unknown"));
    assert.ok(!isProvidersReturnPath("https://example.test/providers"));
    assert.ok(!isProvidersReturnPath(null));
});

test("workspace URLs use canonical owner/repository segments and same-origin APIs", () => {
    const workspaceId = "Acme/Fixture";
    assert.ok(isWorkspaceId(workspaceId));
    assert.equal(workspacePath(workspaceId), "/workspaces/Acme/Fixture");
    assert.equal(workspaceConfigPath(workspaceId), "/api/workspaces/Acme/Fixture");
    assert.equal(workspacePlaytestApprovalPath(workspaceId), "/api/workspaces/Acme/Fixture/playtesting-approval");
    assert.equal(workspacePlaytestApprovalPath(workspaceId, true), "/api/workspaces/Acme/Fixture/playtesting-approval/revoke");
    assert.equal(
        workspaceVisualPlaytestTargetRevocationPath(workspaceId, "target id"),
        "/api/workspaces/Acme/Fixture/playtesting-visual-targets/target%20id/revoke"
    );

    assert.ok(isWorkspacesReturnPath("/workspaces"));
    assert.ok(isWorkspacesReturnPath(workspacePath(workspaceId)));
    assert.ok(!isWorkspacesReturnPath("/workspaces/Acme%2FFixture"));
    assert.ok(!isWorkspacesReturnPath("/workspaces/Acme/Fixture/extra"));
    assert.ok(!isWorkspacesReturnPath("https://example.test/workspaces/Acme/Fixture"));
    assert.ok(!isWorkspacesReturnPath(null));
});

test("query value helpers normalize scalar and repeated URL parameters consistently", () => {
    assert.equal(firstQueryValue(undefined), undefined);
    assert.equal(firstQueryValue([]), undefined);
    assert.equal(firstQueryValue("alpha"), "alpha");
    assert.equal(firstQueryValue(["alpha", "beta"]), "alpha");

    assert.equal(singleQueryValue(undefined), undefined);
    assert.equal(singleQueryValue([]), undefined);
    assert.equal(singleQueryValue("alpha"), "alpha");
    assert.equal(singleQueryValue(["alpha"]), "alpha");
    assert.equal(singleQueryValue(["alpha", "beta"]), undefined);
});
