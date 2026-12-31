import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";

import { Cli, Mcp } from "incur";

import type { InstallCommandBackend } from "../src/cli/install.ts";
import type { LeaseCommandBackend } from "../src/cli/lease.ts";
import type { RouterCommandBackend } from "../src/cli/router.ts";
import type { XacpxRecoveryCommandBackend } from "../src/cli/xacpx-recovery.ts";
import { createInstallCli, createLeaseCli, createRouterCli, createXacpxRecoveryCli } from "../src/operations/host/lifecycle.ts";
import { installCommandOptionsSchema } from "../src/platform/install-command.ts";
import { operatorRecoveryInspectInputSchema } from "../src/shared/xacpx-recovery-contract.ts";

type ServeableCli = Pick<ReturnType<typeof createRouterCli>, "serve">;

async function captureCli(cli: ServeableCli, argv: string[]): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
        await cli.serve(argv, {
            exit: (code) => {
                status = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        return { output: chunks.join(""), status: process.exitCode ?? status };
    } finally {
        process.exitCode = previousExitCode;
    }
}

test("Router lifecycle help and execution come from Incur definitions", async () => {
    const calls: string[] = [];
    const backend: RouterCommandBackend = {
        run: () => {
            calls.push("run");
            return 0;
        },
        ensure: () => {
            calls.push("ensure");
            return 3;
        },
        rollback: async () => {
            calls.push("rollback");
            return { activeGenerationId: "release-a", retiringGenerationId: null };
        }
    };
    const cli = createRouterCli(backend);
    const help = await captureCli(cli, ["--help"]);
    assert.equal(help.status, 0);
    for (const command of ["run", "ensure", "rollback"]) assert.ok(help.output.includes(command));

    const ensured = await captureCli(cli, ["ensure"]);
    assert.equal(ensured.status, 3);
    assert.deepEqual(calls, ["ensure"]);

    const rolledBack = await captureCli(cli, ["rollback", "--json"]);
    assert.equal(rolledBack.status, 0);
    assert.match(rolledBack.output, /"activeGenerationId": "release-a"/u);
    assert.deepEqual(calls, ["ensure", "rollback"]);

    const commands = Cli.toCommands.get(cli);
    assert.ok(commands);
    assert.deepEqual(Mcp.collectTools(commands, []), [], "host Router commands are not MCP tools");
});

test("installer options use Incur defaults and reject incompatible combinations before execution", async () => {
    const installations: unknown[] = [];
    let checkCount = 0;
    const backend: InstallCommandBackend = {
        install: (options) => {
            installations.push(options);
            return 0;
        },
        check: () => {
            checkCount += 1;
            return 0;
        }
    };
    const cli = createInstallCli(backend);

    const materialized = await captureCli(cli, ["--materialize-only"]);
    assert.equal(materialized.status, 0);
    assert.equal(checkCount, 0);
    assert.deepEqual(installations, [
        {
            materializeOnly: true,
            rotateIngressSecret: false,
            enableChatgptTunnel: false,
            disableChatgptTunnel: false
        }
    ]);

    const checked = await captureCli(cli, ["--check"]);
    assert.equal(checked.status, 0);
    assert.equal(checkCount, 1);

    const invalidInput = installCommandOptionsSchema.safeParse({
        check: false,
        materializeOnly: true,
        rotateIngressSecret: false,
        enableChatgptTunnel: true,
        disableChatgptTunnel: false
    });
    assert.equal(invalidInput.success, false);
    await captureCli(cli, ["--materialize-only", "--enable-chatgpt-tunnel"]);
    assert.equal(installations.length, 1, "invalid options are rejected before the install handler runs");
});

test("lease commands parse positional keys and defaults from their Incur contracts", async () => {
    const releases: { workspaceKey: string; force: boolean }[] = [];
    const backend: LeaseCommandBackend = {
        location: "/private/run",
        list: () => [],
        release: (workspaceKey, force) => {
            releases.push({ workspaceKey, force });
            return { released: true, reason: "settled" };
        }
    };
    const cli = createLeaseCli(backend);

    const listing = await captureCli(cli, ["list"]);
    assert.equal(listing.status, 0);
    assert.match(listing.output, /No workspace leases are held/u);

    const released = await captureCli(cli, ["release", "workspace-a"]);
    assert.equal(released.status, 0);
    assert.deepEqual(releases, [{ workspaceKey: "workspace-a", force: false }]);

    const forced = await captureCli(cli, ["release", "workspace-b", "--force"]);
    assert.equal(forced.status, 0);
    assert.deepEqual(releases.at(-1), { workspaceKey: "workspace-b", force: true });

    const commands = Cli.toCommands.get(cli);
    assert.ok(commands);
    assert.deepEqual(Mcp.collectTools(commands, []), [], "host lease commands are not MCP tools");
});

test("XACPX recovery uses shared validated arguments and injected local/live authorities", async () => {
    const calls: unknown[] = [];
    const backend: XacpxRecoveryCommandBackend = {
        list: (dirtyOnly) => {
            calls.push({ action: "list", dirtyOnly });
            return [];
        },
        inspect: async (target, mode) => {
            calls.push({ action: "inspect", target, mode });
            return { coordinatorSession: target.coordinatorSession, liveOwner: mode === "live" };
        },
        reconcile: async (target, mode) => {
            calls.push({ action: "reconcile", target, mode });
            return "reconciled";
        },
        inspectTurn: async (reservationId) => {
            calls.push({ action: "inspect-turn", reservationId });
            throw new Error("No such retained turn reservation.");
        },
        settleTurn: async (settlement) => {
            calls.push({ action: "settle-turn", settlement });
            return "settled";
        }
    };
    const cli = createXacpxRecoveryCli(backend);
    const workspace = path.resolve("workspace-a");

    const listed = await captureCli(cli, ["list"]);
    assert.equal(listed.status, 0);
    assert.deepEqual(calls.shift(), { action: "list", dirtyOnly: false });

    const inspected = await captureCli(cli, ["inspect-live", "coordinator-a", workspace, "--json"]);
    assert.equal(inspected.status, 0);
    assert.deepEqual(calls.shift(), {
        action: "inspect",
        target: { coordinatorSession: "coordinator-a", workspace },
        mode: "live"
    });

    const relativeTarget = operatorRecoveryInspectInputSchema.safeParse({
        coordinatorSession: "coordinator-a",
        workspace: "relative/path"
    });
    assert.equal(relativeTarget.success, false);
    await captureCli(cli, ["inspect", "coordinator-a", "relative/path"]);
    assert.equal(calls.length, 0, "invalid targets never reach either recovery authority");

    const reconciled = await captureCli(cli, ["reconcile-offline", "coordinator-a", workspace, "a".repeat(64), "operator verified cleanup"]);
    assert.equal(reconciled.status, 0);
    assert.deepEqual(calls, [
        {
            action: "reconcile",
            target: {
                coordinatorSession: "coordinator-a",
                workspace,
                checkpointDigest: "a".repeat(64),
                evidence: "operator verified cleanup"
            },
            mode: "offline"
        }
    ]);
    calls.length = 0;

    const reservationId = randomUUID();
    await captureCli(cli, ["inspect-turn", "not-an-id"]);
    await captureCli(cli, ["settle-turn", reservationId, "not-a-digest", "checked"]);
    assert.equal(calls.length, 0, "an invalid turn or digest never reaches the Router");
    const missing = await captureCli(cli, ["inspect-turn", reservationId]);
    assert.match(missing.output, /No such retained turn/u);
    const settled = await captureCli(cli, ["settle-turn", reservationId, "b".repeat(64), "operator verified cleanup"]);
    assert.equal(settled.status, 0);
    assert.deepEqual(calls, [
        { action: "inspect-turn", reservationId },
        { action: "settle-turn", settlement: { reservationId, evidenceDigest: "b".repeat(64), evidence: "operator verified cleanup" } }
    ]);
    const commands = Cli.toCommands.get(cli);
    assert.ok(commands);
    assert.deepEqual(Mcp.collectTools(commands, []), [], "turn recovery is hidden without the host-admin capability");
});
