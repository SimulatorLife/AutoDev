import assert from "node:assert/strict";
import test from "node:test";

import { type GatewayCommandBackend } from "../../runtime/src/cli/gateway.ts";
import { createGatewayCli } from "../../runtime/src/operations/host/diagnostics.ts";

const ENROLLMENT = "00000000-0000-4000-8000-0000000000e1";
const CONVERSATION = "3f6b2c10-9a44-4c2e-8f0a-6d1e2b3c4d5e";
const TAB = {
    enrollmentId: ENROLLMENT,
    status: "revoked" as const,
    browserConversationId: "6b119978-6f5c-83e8-950b-a11aa23bc2a2",
    conversationKey: null,
    role: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    verifiedAt: null,
    revokedAt: "2026-12-03T00:01:00.000Z",
    revokedReason: "Revoked by operator.",
    inFlightDispatchId: null,
    lastDecision: null,
    origin: "operator" as const,
    activation: null
};

interface CliResult {
    readonly exitCode: number;
    readonly output: string;
}

type ServableCli = Pick<ReturnType<typeof createGatewayCli>, "serve">;

async function serve(cli: ServableCli, argv: string[]): Promise<CliResult> {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    let exitCode = 0;
    let output = "";
    try {
        await cli.serve(argv, {
            stdout: (chunk) => {
                output += chunk;
            },
            exit: (code) => {
                exitCode = code;
            }
        });
        return { exitCode: process.exitCode ?? exitCode, output };
    } finally {
        process.exitCode = previousExitCode;
    }
}

function backend(overrides: Partial<GatewayCommandBackend> = {}): GatewayCommandBackend {
    return {
        checkTasks: async () => [],
        checkTools: async () => [],
        checkXacpx: async () => [],
        goalTabsList: () => [TAB],
        goalTabsEnroll: async () => ({ enrollment: { ...TAB, status: "challenging" }, submitted: true }),
        goalTabsRevoke: () => TAB,
        ...overrides
    };
}

test("gateway goal-tabs help and validation come from the Incur definitions", async () => {
    const cli = createGatewayCli(backend());
    const help = await serve(cli, ["goal-tabs", "list", "--help"]);
    assert.equal(help.exitCode, 0, help.output);
    assert.match(help.output, /List local browser tab enrollments/u);

    const missingConversation = await serve(cli, ["goal-tabs", "enroll"]);
    assert.notEqual(missingConversation.exitCode, 0);
    assert.match(missingConversation.output, /conversation/u);

    const missingEnrollment = await serve(cli, ["goal-tabs", "revoke"]);
    assert.notEqual(missingEnrollment.exitCode, 0);

    const unknownOption = await serve(cli, ["goal-tabs", "revoke", "--enrollment", ENROLLMENT, "--tab", ENROLLMENT]);
    assert.notEqual(unknownOption.exitCode, 0);
});

test("gateway goal-tabs list preserves the closed-tab decision and reason", async () => {
    const reason = "The enrolled tab was closed.";
    const closedTab = {
        ...TAB,
        revokedReason: reason,
        lastDecision: {
            decision: "tab_closed" as const,
            lifecycle: null,
            reason,
            observedAt: "2026-12-03T00:01:00.000Z"
        }
    };
    const result = await serve(createGatewayCli(backend({ goalTabsList: () => [closedTab] })), ["goal-tabs", "list"]);

    assert.equal(result.exitCode, 0, result.output);
    const listing = JSON.parse(result.output) as { tabs: (typeof closedTab)[] };
    assert.equal(listing.tabs[0]?.lastDecision.decision, "tab_closed");
    assert.equal(listing.tabs[0]?.lastDecision.reason, reason);
    assert.equal(listing.tabs[0]?.revokedReason, reason);
});

test("gateway goal-tabs enrollment records the selected conversation and reports uncertain submission", async () => {
    let enrolled: string | undefined;
    const submitted = await serve(
        createGatewayCli(
            backend({
                goalTabsEnroll: async (conversation) => {
                    enrolled = conversation;
                    return { enrollment: { ...TAB, status: "challenging" }, submitted: true };
                }
            })
        ),
        ["goal-tabs", "enroll", "--conversation", CONVERSATION]
    );

    assert.equal(submitted.exitCode, 0, submitted.output);
    assert.equal(enrolled, CONVERSATION);
    assert.equal(JSON.parse(submitted.output).submitted, true);

    const uncertain = await serve(createGatewayCli(backend({ goalTabsEnroll: async () => ({ enrollment: TAB, submitted: false }) })), [
        "goal-tabs",
        "enroll",
        "--conversation",
        CONVERSATION
    ]);
    assert.equal(uncertain.exitCode, 1, uncertain.output);
    assert.equal(JSON.parse(uncertain.output).ok, false);
});

test("gateway goal-tabs revoke records its reason and reports missing enrollments", async () => {
    let seen: [string, string] | undefined;
    const revoked = await serve(
        createGatewayCli(
            backend({
                goalTabsRevoke: (id, reason) => {
                    seen = [id, reason];
                    return TAB;
                }
            })
        ),
        ["goal-tabs", "revoke", "--enrollment", ENROLLMENT, "--reason", "Tab closed."]
    );

    assert.equal(revoked.exitCode, 0, revoked.output);
    assert.deepEqual(seen, [ENROLLMENT, "Tab closed."]);
    assert.equal(JSON.parse(revoked.output).ok, true);

    const missing = await serve(createGatewayCli(backend({ goalTabsRevoke: () => null })), ["goal-tabs", "revoke", "--enrollment", ENROLLMENT]);
    assert.equal(missing.exitCode, 1, missing.output);
    assert.equal(JSON.parse(missing.output).ok, false);
});
