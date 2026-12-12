import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";

import { RUNTIME_OBSERVATION_SIGNAL_INVENTORY } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "t".repeat(64);
const RUNTIME_STATUS_OPERATION_PATH = "/control/operations/get-runtime-status";

function authenticatedRequest(): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method: "GET",
        url: RUNTIME_STATUS_OPERATION_PATH,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": "runtime-signal-test"
        }
    }) as unknown as IncomingMessage;
}

test("the runtime projection declares what its telemetry observes, and what it cannot", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = "runtime-signal-test";
    try {
        const response = responseRecorder();
        await didHandleControlApiRequest(authenticatedRequest(), response, RUNTIME_STATUS_OPERATION_PATH);
        assert.equal(response.statusCode, 200);
        const envelope = responseBody(response);
        const body = envelope?.data as Record<string, unknown> | undefined;

        // The declaration is the authority a Usage panel consults before it
        // reports a count, so it travels with the projection itself.
        assert.deepEqual(body?.telemetry, RUNTIME_OBSERVATION_SIGNAL_INVENTORY);

        const signals = (body?.telemetry as { signals: readonly { id: string; availability: string; reason: string | null }[] }).signals;
        const compaction = signals.find((signal) => signal.id === "context-compaction");
        assert.ok(compaction, "the context-compaction signal");
        // The Runtime observes the compactions the agent reports through its
        // ACP session, so it publishes the signal: a panel may answer with a
        // measured count, including a count of none.
        assert.equal(compaction.availability, "published");
        assert.equal(compaction.reason, null);

        const hop = signals.find((signal) => signal.id === "provider-hop");
        assert.equal(hop?.availability, "not-published");
        // The reason is part of the evidence: it says why the signal cannot
        // be observed, which is a fact about the deployment.
        assert.ok(hop?.reason && hop.reason.length > 0, "the reason the provider-hop signal is unobservable");

        const logicalRequest = signals.find((signal) => signal.id === "logical-request");
        assert.equal(logicalRequest?.availability, "published");
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});
