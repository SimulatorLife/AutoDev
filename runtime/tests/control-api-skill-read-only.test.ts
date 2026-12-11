import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const OPERATOR_ACTOR = "test-operator";

function request(method: string, url: string): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method,
        url,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": OPERATOR_ACTOR
        }
    }) as unknown as IncomingMessage;
}

test("the retired skills collection and content paths have no compatibility routes", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;

    try {
        const retiredRoutes = [
            ["GET", "/control/skills"],
            ["GET", "/control/skills/release-checklist"],
            ["GET", "/control/skills/release-checklist/content"],
            ["PATCH", "/control/skills/release-checklist/content"],
            ["POST", "/control/skills/release-checklist/content"],
            ["PUT", "/control/skills/release-checklist/content"],
            ["DELETE", "/control/skills/release-checklist/content"]
        ] as const;

        for (const [method, route] of retiredRoutes) {
            const response = responseRecorder();
            await didHandleControlApiRequest(request(method, route), response, route);
            assert.equal(response.statusCode, 404, `${method} ${route}`);
            const error = JSON.parse(response.body ?? "{}") as { readonly error?: { readonly code?: string } };
            assert.equal(error.error?.code, "autodev_control_api_unknown_path", `${method} ${route}`);
        }
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});
