import assert from "node:assert/strict";
import test from "node:test";

import type { QualificationArea, QualificationRun } from "@simulatorlife/autodev-core";
import type { GatewayCommandBackend } from "../src/cli/gateway.ts";
import type { PlaytestCommandBackend } from "../src/operations/host/diagnostics.ts";
import type { QualifyCommandBackend, QualifyCommandOptions } from "../src/cli/qualify.ts";
import type { BrowserTabEnrollmentView } from "../src/mcp/chatgpt-browser-enrollments.ts";
import { createGatewayCli, createPlaytestCli, createQualifyCli } from "../src/operations/host/diagnostics.ts";

type ServableCli = Pick<ReturnType<typeof createGatewayCli>, "serve">;

interface Invocation {
    readonly output: string;
    readonly exitCode: number | undefined;
}

async function invoke(cli: ServableCli, args: string[]): Promise<Invocation> {
    const chunks: string[] = [];
    const previousExitCode = process.exitCode;
    let exitCode: number | undefined;
    process.exitCode = undefined;
    try {
        await cli.serve(args, {
            stdout: (chunk: string) => chunks.push(chunk),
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
    const playtest = createPlaytestCli();
    const qualify = createQualifyCli();

    assert.equal(gateway.name, "gateway");
    assert.equal(playtest.name, "playtest");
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

    const playtestHelp = await invoke(playtest, ["--help"]);
    assert.match(playtestHelp.output, /conformance/u);

    const playtestInitHelp = await invoke(playtest, ["init", "--help"]);
    assert.match(playtestInitHelp.output, /--checkout-root/u);

    const playtestCheckHelp = await invoke(playtest, ["check", "--help"]);
    assert.match(playtestCheckHelp.output, /--write-hashes/u);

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
                    status: "ok",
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
                    expectedTools: ["workspace__get_goal"],
                    actualTools: ["workspace__get_goal"],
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
            ["ok"]
        );
        assert.equal(result.exitCode, undefined);
        assert.equal(calls.at(-1), expectedCall);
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

test("playtest definitions parse defaults and flags before calling the injected adapter", async () => {
    const calls: unknown[][] = [];
    const backend: PlaytestCommandBackend = {
        init: async (checkoutRoot, options) => {
            calls.push(["init", checkoutRoot, options]);
            return {
                exitCode: 0,
                messages: [{ level: "info", text: "initialized" }]
            };
        },
        check: async (checkoutRoot, writeHashes) => {
            calls.push(["check", checkoutRoot, writeHashes]);
            return {
                exitCode: 0,
                problems: [],
                hashes: {},
                messages: [{ level: "info", text: "playtest check passed" }]
            };
        },
        conformance: async (checkoutRoot) => {
            calls.push(["conformance", checkoutRoot]);
            return {
                exitCode: 0,
                messages: [{ level: "info", text: "conformance passed" }]
            };
        }
    };
    const cli = createPlaytestCli(backend);

    const initialized = await invoke(cli, [
        "init",
        "--checkout-root",
        "/tmp/game",
        "--scaffold",
        "src/adapter.js",
        "--factory",
        "makeGame",
        "--json"
    ]);
    assert.equal((jsonData(initialized.output) as { exitCode: number }).exitCode, 0);
    assert.deepEqual(calls[0], ["init", "/tmp/game", { scaffold: "src/adapter.js", factory: "makeGame" }]);

    await invoke(cli, ["check", "--checkout-root", "/tmp/game", "--write-hashes", "--json"]);
    assert.deepEqual(calls[1], ["check", "/tmp/game", true]);

    await invoke(cli, ["conformance", "--checkout-root", "/tmp/game", "--json"]);
    assert.deepEqual(calls[2], ["conformance", "/tmp/game"]);

    await invoke(cli, ["init", "--json"]);
    assert.deepEqual(calls[3], ["init", ".", { factory: "createGame" }]);

    await invoke(cli, ["check", "--json"]);
    assert.deepEqual(calls[4], ["check", ".", false]);

    await invoke(cli, ["conformance", "--json"]);
    assert.deepEqual(calls[5], ["conformance", "."]);
});

test("playtest Zod validation prevents handlers from receiving invalid scaffold paths", async () => {
    let calls = 0;
    const backend: PlaytestCommandBackend = {
        init: () => {
            calls += 1;
            return { exitCode: 0, messages: [] };
        },
        check: () => {
            calls += 1;
            return { exitCode: 0, problems: [], hashes: {}, messages: [] };
        },
        conformance: () => {
            calls += 1;
            return { exitCode: 0, messages: [] };
        }
    };

    const result = await invoke(createPlaytestCli(backend), ["init", "--scaffold", "", "--json"]);
    assert.equal(calls, 0);
    assert.equal(result.exitCode, 1);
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
});
