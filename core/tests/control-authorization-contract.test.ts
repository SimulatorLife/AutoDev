import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_PLAYTESTING_SERVICE_ROLES,
    LOCAL_CONTROL_API_ACTOR,
    type ControlApiActor,
    type ControlApiAuthorization,
    type ControlApiAvailability,
    type ControlApiConfig,
    type ControlApiPlaytestingServiceRole,
    type ControlApiRole
} from "../src/control/types.ts";

test("Core owns the Control API role vocabulary and the local installation identity", () => {
    const viewer: ControlApiRole = "viewer";
    const operator: ControlApiRole = "operator";
    assert.deepEqual([viewer, operator], ["viewer", "operator"]);
    assert.equal(LOCAL_CONTROL_API_ACTOR, "autodev-local");
});

test("the Core-owned Playtesting service roles are the runtime-checked role vocabulary", () => {
    const validatorRole: ControlApiPlaytestingServiceRole = "validator";
    assert.equal(validatorRole, "validator");
    assert.deepEqual(CONTROL_API_PLAYTESTING_SERVICE_ROLES, ["playtester", "validator", "root", "operator"]);
});

test("the Core-owned actor carries the host-admin and Playtesting service identities", () => {
    const hostAdmin: ControlApiActor = { actor: "host-admin", role: "operator", hostAdmin: true };
    const playtestingService: ControlApiActor = {
        actor: "autodev-playtester-runtime",
        role: "operator",
        playtestingService: true,
        playtestingServiceRole: "playtester"
    };
    const plain: ControlApiActor = { actor: "viewer", role: "viewer" };

    assert.equal(hostAdmin.hostAdmin, true);
    assert.equal(playtestingService.playtestingService, true);
    assert.equal(playtestingService.playtestingServiceRole, "playtester");
    assert.equal(plain.hostAdmin, undefined);
    assert.equal(plain.playtestingService, undefined);
});

test("the Core-owned configuration carries the host-admin allowlist beside the viewer and operator sets", () => {
    const config: ControlApiConfig = {
        serviceToken: "t".repeat(64),
        viewers: new Set(["viewer"]),
        operators: new Set(["operator"]),
        hostAdmins: new Set(["host-admin"])
    };

    assert.equal(config.viewers.has("viewer"), true);
    assert.equal(config.operators.has("operator"), true);
    assert.equal(config.hostAdmins.has("host-admin"), true);
});

test("the Core-owned availability and authorization unions narrow on the Core-owned contracts", () => {
    const config: ControlApiConfig = {
        serviceToken: "t".repeat(64),
        viewers: new Set<string>(),
        operators: new Set<string>(),
        hostAdmins: new Set(["host-admin"])
    };
    const enabled: ControlApiAvailability = { enabled: true, config };
    const disabled: ControlApiAvailability = { enabled: false, reason: "Configure AUTODEV_CONTROL_API_TOKEN." };

    assert.equal(enabled.enabled, true);
    if (!enabled.enabled) throw new Error("the enabled availability must expose its configuration");
    assert.equal(enabled.config.hostAdmins.has("host-admin"), true);
    assert.equal(disabled.enabled, false);
    if (disabled.enabled) throw new Error("the disabled availability must not expose a configuration");
    assert.equal(disabled.reason, "Configure AUTODEV_CONTROL_API_TOKEN.");

    const authorized: ControlApiAuthorization = { authorized: true, actor: "operator", role: "operator", hostAdmin: true };
    const denied: ControlApiAuthorization = {
        authorized: false,
        status: 403,
        code: "autodev_control_api_actor_forbidden",
        message: "The AutoDev user is not authorized for AutoDev control."
    };

    assert.equal(authorized.authorized, true);
    if (!authorized.authorized) throw new Error("the authorized decision must expose the admitted actor");
    assert.equal(authorized.role, "operator");
    assert.equal(authorized.hostAdmin, true);
    assert.equal(denied.authorized, false);
    if (denied.authorized) throw new Error("the refused decision must not expose an actor");
    assert.equal(denied.status, 403);
});
