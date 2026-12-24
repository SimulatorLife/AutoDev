import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    type ControlApiActor,
    type ControlApiAvailability,
    type ControlApiConfig,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import { getControlApiAvailability } from "../src/shared/control-api-authorization.ts";
import { makeRequest, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const HOST_ADMIN_ACTOR = "host-admin";
const OPERATOR_ACTOR = "operator";
const VIEWER_ACTOR = "viewer";
const OPENAPI_PATH = `${CONTROL_API_OPERATIONS_PATH}/openapi.json`;

interface ControlApiAllowlists {
    readonly viewers?: string;
    readonly operators?: string;
    readonly hostAdmins?: string;
}

async function withControlApiAllowlists<T>(allowlists: ControlApiAllowlists, run: () => Promise<T>): Promise<T> {
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        hostAdmins: process.env.AUTODEV_CONTROL_HOST_ADMINS
    };
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = allowlists.viewers ?? "";
    process.env.AUTODEV_CONTROL_OPERATORS = allowlists.operators ?? "";
    process.env.AUTODEV_CONTROL_HOST_ADMINS = allowlists.hostAdmins ?? "";
    try {
        return await run();
    } finally {
        if (previous.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previous.token;
        if (previous.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previous.viewers;
        if (previous.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previous.operators;
        if (previous.hostAdmins === undefined) delete process.env.AUTODEV_CONTROL_HOST_ADMINS;
        else process.env.AUTODEV_CONTROL_HOST_ADMINS = previous.hostAdmins;
    }
}

/**
Request the authenticated Control API surface and report the actor the gateway
admitted, if any.
*/
async function requestAs(actor: string): Promise<{ readonly statusCode: number; readonly admitted: ControlApiActor | null }> {
    const request = makeRequest("GET", OPENAPI_PATH);
    Object.assign(request.headers, {
        authorization: "Bearer " + SERVICE_TOKEN,
        "x-autodev-actor": actor
    });
    const response = responseRecorder();
    let admitted: ControlApiActor | null = null;
    await didHandleControlApiRequest(request, response, OPENAPI_PATH, {
        operationsCliFactory: (operationEnvironment, authenticatedActor) => {
            admitted = authenticatedActor;
            return createAutoDevelopmentControlCli({
                environment: operationEnvironment,
                operatorActor: authenticatedActor.role === "operator" ? authenticatedActor.actor : null
            });
        }
    });
    return { statusCode: response.statusCode, admitted };
}

test("the Control API availability is the Core-owned contract and carries the host-admin allowlist", () => {
    const availability: ControlApiAvailability = getControlApiAvailability({
        AUTODEV_CONTROL_API_TOKEN: SERVICE_TOKEN,
        AUTODEV_CONTROL_VIEWERS: VIEWER_ACTOR,
        AUTODEV_CONTROL_OPERATORS: OPERATOR_ACTOR,
        AUTODEV_CONTROL_HOST_ADMINS: HOST_ADMIN_ACTOR
    });

    assert.equal(availability.enabled, true);
    if (!availability.enabled) throw new Error("a configured service credential must enable the Control API");
    const config: ControlApiConfig = availability.config;
    assert.equal(config.serviceToken, SERVICE_TOKEN);
    assert.equal(config.viewers.has(VIEWER_ACTOR), true);
    assert.equal(config.operators.has(OPERATOR_ACTOR), true);
    assert.equal(config.hostAdmins.has(HOST_ADMIN_ACTOR), true);
});

test("the single-user fallback admits the Core-owned local identity when no allowlist is configured", () => {
    const availability: ControlApiAvailability = getControlApiAvailability({ AUTODEV_CONTROL_API_TOKEN: SERVICE_TOKEN });

    assert.equal(availability.enabled, true);
    if (!availability.enabled) throw new Error("a configured service credential must enable the Control API");
    assert.equal(availability.config.operators.has(LOCAL_CONTROL_API_ACTOR), true);
    assert.equal(availability.config.hostAdmins.size, 0);
});

test("an admitted actor satisfies the Core-owned actor contract", async () => {
    await withControlApiAllowlists({ operators: OPERATOR_ACTOR }, async () => {
        const operator = await requestAs(OPERATOR_ACTOR);
        assert.equal(operator.statusCode, 200);
        assert.ok(operator.admitted, "an allowed operator is admitted");
        assert.equal(operator.admitted.actor, OPERATOR_ACTOR);
        assert.equal(operator.admitted.role, "operator");
        assert.equal(operator.admitted.hostAdmin, undefined);
        assert.equal(operator.admitted.playtestingService, undefined);
    });

    await withControlApiAllowlists({ hostAdmins: HOST_ADMIN_ACTOR }, async () => {
        const hostAdmin = await requestAs(HOST_ADMIN_ACTOR);
        assert.equal(hostAdmin.statusCode, 200);
        assert.ok(hostAdmin.admitted, "an allowed host administrator is admitted");
        assert.equal(hostAdmin.admitted.actor, HOST_ADMIN_ACTOR);
        assert.equal(hostAdmin.admitted.role, "viewer");
        assert.equal(hostAdmin.admitted.hostAdmin, true);
    });
});

test("an actor outside every allowlist is refused before any operation runs", async () => {
    await withControlApiAllowlists({ viewers: VIEWER_ACTOR, operators: OPERATOR_ACTOR }, async () => {
        const refused = await requestAs("not-allowed");
        assert.equal(refused.statusCode, 403);
        assert.equal(refused.admitted, null);
    });
});
