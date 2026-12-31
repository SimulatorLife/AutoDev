import assert from "node:assert/strict";
import test from "node:test";

import type { QualificationRun } from "@simulatorlife/autodev-core";

import type { GatewayCommandBackend } from "../src/cli/gateway.ts";
import type { QualifyCommandBackend, QualifyCommandOptions } from "../src/cli/qualify.ts";
import type { BrowserTabEnrollmentView } from "../src/mcp/chatgpt-browser-enrollments.ts";
import { createGatewayCli, createQualifyCli } from "../src/operations/host/diagnostics.ts";

type ServableCli = Pick<ReturnType<typeof createGatewayCli>, "serve">;

interface Invocation {
    readonly output: string;
    readonly exitCode: number | undefined;
}

async function invoke(cli: ServableCli, arguments_: string[]): Promise<Invocation> {
    const chunks: string[] = [];
    const previousExitCode = process.exitCode;
    let exitCode: number | undefined;
    process.exitCode = undefined;
    try {
        await cli.serve(arguments_, {
            stdout: (chunk: string) => {
                chunks.push(chunk);
            },
            exit: (code: number) => {
                exitCode = code;
            }
        });
        return { output: chunks.join(""), exitCode: exitCode ?? process.exitCode };
    } finally {
        process.exitCode = previousExitCode;
    }
}

function jsonData(output: string): unknown {
    const parsed = JSON.parse(output) as { data?: unknown };
    return parsed.data ?? parsed;
}

const qualificationRun: QualificationRun = {
    runId: "host-diagnostics-test",
    generation: "runtime-generation",
    startedAt: "2026-12-14T10:00:00.000Z",
    completedAt: "2026-12-14T10:01:00.000Z",
    status: "passed",
    areas: ["runtime"],
    counts: { passed: 0, failed: 0, blocked: 0, unsupported: 0, untested: 0 },
    checks: []
};

test("host CLI families expose generated Incur help and retain their root command names", async () => {
    const gateway = createGatewayCli();
    const qualify = createQualifyCli();

    assert.equal(gateway.name, "gateway");
    assert.equal(qualify.name, "qualify");

    const gatewayHelp = await invoke(gateway, ["--help"]);
    assert.match(gatewayHelp.output, /check-tasks/u);
    assert.match(gatewayHelp.output, /check-tools/u);
    assert.match(gatewayHelp.output, /check-xacpx/u);
    assert.match(gatewayHelp.output, /goal-tabs/u);

    const goalTabsHelp = await invoke(gateway, ["goal-tabs", "--help"]);
    assert.match(goalTabsHelp.output, /list/u);
    assert.match(goalTabsHelp.output, /enroll/u);
    assert.match(goalTabsHelp.output, /revoke/u);

    const qualifyHelp = await invoke(qualify, ["--help"]);
    assert.match(qualifyHelp.output, /--area/u);
    assert.match(qualifyHelp.output, /--no-resume/u);
});

test("gateway checks execute through the canonical command handlers and output contracts", async () => {
    const calls: string[] = [];
    const backend: GatewayCommandBackend = {
        checkTasks: async () => {
            calls.push("tasks");
            return [
                {
                    role: "project",
                    surface: "combined",
                    status: "unbound-refusal",
                    protocolVersion: "2025-11-25"
                }
            ];
        },
        checkTools: async () => {
            calls.push("tools");
            return [
                {
                    role: "project",
                    status: "ok",
                    expectedTools: ["workspace_goals__get_goal"],
                    actualTools: ["workspace_goals__get_goal"],
                    missingTools: [],
                    unexpectedTools: [],
                    unpublishedContractServers: [],
                    missingDelegationTools: []
                }
            ];
        },
        checkXacpx: async () => {
            calls.push("xacpx");
            return [{ role: "coordinator", status: "ok" }];
        }
    };
    const cli = createGatewayCli(backend);

    for (const [command, expectedCall] of [
        ["check-tasks", "tasks"],
        ["check-tools", "tools"],
        ["check-xacpx", "xacpx"]
    ] as const) {
        const result = await invoke(cli, [command, "--json"]);
        const data = jsonData(result.output) as {
            ok: boolean;
            roles: Array<{ status: string }>;
        };
        assert.equal(data.ok, true);
        assert.deepEqual(
            data.roles.map((role) => role.status),
            [command === "check-tasks" ? "unbound-refusal" : "ok"]
        );
        assert.equal(result.exitCode, undefined);
        assert.equal(calls.at(-1), expectedCall);
    }
});

test("gateway task CLI accepts only the expected proof for each surface", async () => {
    for (const [surface, status, expected] of [
        ["combined", "unbound-refusal", true],
        ["local-commands", "ok", true],
        ["combined", "ok", false],
        ["local-commands", "unbound-refusal", false],
        ["combined", "listing-failed", false],
        ["combined", "not-advertised", false]
    ] as const) {
        const cli = createGatewayCli({
            checkTasks: async () => [{ role: "fixture", surface, status }],
            checkTools: async () => [],
            checkXacpx: async () => []
        });
        const result = await invoke(cli, ["check-tasks", "--json"]);
        assert.deepEqual(jsonData(result.output), { ok: expected, roles: [{ role: "fixture", surface, status }] });
        assert.equal(result.exitCode, expected ? undefined : 1);
    }
});

test("gateway enrollment actions preserve their validated inputs and enrollment views", async () => {
    const enrollment: BrowserTabEnrollmentView = {
        enrollmentId: "8c3dc2d8-1aef-4dc2-814a-b8e5f50bb434",
        status: "verified",
        browserConversationId: "conversation-123",
        conversationKey: "conversation-key",
        role: "project",
        createdAt: "2026-12-14T10:00:00.000Z",
        verifiedAt: "2026-12-14T10:00:30.000Z",
        revokedAt: null,
        revokedReason: null,
        inFlightDispatchId: null,
        lastDecision: {
            lifecycle: null,
            reason: "workspace goal requested",
            decision: "delivery_observed",
            observedAt: "2026-12-14T10:00:30.000Z"
        },
        origin: "operator",
        activation: null,
        recovery: null
    };
    const calls: unknown[][] = [];
    const backend: GatewayCommandBackend = {
        checkTasks: async () => [],
        checkTools: async () => [],
        checkXacpx: async () => [],
        goalTabsList: () => [enrollment],
        goalTabsEnroll: async (conversationId) => {
            calls.push(["enroll", conversationId]);
            return { enrollment, submitted: true };
        },
        goalTabsRevoke: (enrollmentId, reason) => {
            calls.push(["revoke", enrollmentId, reason]);
            return enrollment;
        }
    };
    const cli = createGatewayCli(backend);

    const listed = await invoke(cli, ["goal-tabs", "list", "--json"]);
    assert.deepEqual((jsonData(listed.output) as { tabs: unknown[] }).tabs, [enrollment]);

    const enrolled = await invoke(cli, ["goal-tabs", "enroll", "--conversation", "https://chatgpt.com/c/conversation-123", "--json"]);
    assert.equal((jsonData(enrolled.output) as { ok: boolean; submitted: boolean }).ok, true);
    assert.deepEqual(calls[0], ["enroll", "https://chatgpt.com/c/conversation-123"]);

    const revoked = await invoke(cli, ["goal-tabs", "revoke", "--enrollment", enrollment.enrollmentId, "--json"]);
    assert.equal((jsonData(revoked.output) as { ok: boolean }).ok, true);
    assert.deepEqual(calls[1], ["revoke", enrollment.enrollmentId, "Revoked by operator."]);
});

test("qualify repeatable areas and resume defaults are parsed by the canonical CLI definition", async () => {
    const received: QualifyCommandOptions[] = [];
    const backend: QualifyCommandBackend = {
        qualify: async (options) => {
            received.push(options);
            return qualificationRun;
        }
    };
    const cli = createQualifyCli(backend);

    const explicit = await invoke(cli, ["--area", "runtime", "--area", "gateway", "--no-resume", "--json"]);
    assert.deepEqual(received[0], {
        areas: ["runtime", "gateway"],
        resume: false
    });
    assert.equal((jsonData(explicit.output) as { status: string }).status, "passed");

    await invoke(cli, ["--json"]);
    assert.deepEqual(received[1], { resume: true });

    await invoke(cli, ["--workspace", "owner/project", "--role", "worker", "--json"]);
    assert.deepEqual(received[2], { resume: true, toolScopes: { workspaces: ["owner/project"], roles: ["worker"] } });
    await invoke(cli, ["--every-scope", "--json"]);
    assert.deepEqual(received[3], { resume: true, toolScopes: { workspaces: undefined, roles: undefined } });

    // A run limited to another area would leave the asked-for calls out.
    const contradictory = await invoke(cli, ["--area", "runtime", "--every-scope", "--json"]);
    assert.equal(contradictory.exitCode, 1);
    assert.equal(received.length, 4);
});
