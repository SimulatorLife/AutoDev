import assert from "node:assert/strict";
import test from "node:test";

import { continuationActivityBlocker } from "../src/mcp/workspace-control.ts";

test("continuationActivityBlocker fails closed when activity is undefined", () => {
    assert.equal(continuationActivityBlocker(undefined), "Workspace activity could not be verified.");
});

test("continuationActivityBlocker enforces requiresHumanInput > providerWaitRole > busy > idle precedence", () => {
    assert.equal(
        continuationActivityBlocker({
            requiresHumanInput: true,
            providerWaitRole: "worker",
            busy: true,
            summary: "Approval is required."
        }),
        "Approval is required."
    );
    assert.equal(
        continuationActivityBlocker({
            requiresHumanInput: true,
            providerWaitRole: "worker",
            busy: true
        }),
        "Human input or approval is required before continuing."
    );
    assert.equal(
        continuationActivityBlocker({
            requiresHumanInput: true,
            busy: false,
            summary: ""
        }),
        "Human input or approval is required before continuing."
    );

    assert.equal(
        continuationActivityBlocker({
            providerWaitRole: "worker",
            busy: true,
            summary: "Worker provider is unavailable."
        }),
        "Worker provider is unavailable."
    );
    assert.equal(
        continuationActivityBlocker({
            providerWaitRole: "worker",
            busy: false
        }),
        "The required delegated provider is unavailable."
    );
    assert.equal(
        continuationActivityBlocker({
            providerWaitRole: "worker",
            busy: true,
            summary: ""
        }),
        "The required delegated provider is unavailable."
    );

    assert.equal(
        continuationActivityBlocker({
            busy: true,
            summary: "XACPX coordinator still has active work."
        }),
        "XACPX coordinator still has active work."
    );
    assert.equal(
        continuationActivityBlocker({
            busy: true
        }),
        "Workspace work is still in progress."
    );
    assert.equal(
        continuationActivityBlocker({
            busy: true,
            summary: ""
        }),
        "Workspace work is still in progress."
    );

    assert.equal(continuationActivityBlocker({ busy: false }), null);
    assert.equal(continuationActivityBlocker({ busy: false, summary: "Idle workspace" }), null);
});
