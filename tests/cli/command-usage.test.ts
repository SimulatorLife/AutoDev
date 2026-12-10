import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";

import { EXTERNAL_SUBCOMMANDS } from "../../runtime/src/cli/gateway.ts";

/**
What a caller is told when they get a command wrong.

These paths are the CLI's most-used failure modes and used to be its least
informative. Every family declared its accepted values twice -- once as a
TypeScript union, once as a chain of `!==` comparisons in the dispatcher --
and the hand-typed `--help` string spelled them a third time. Nothing tied
the three together, which is why the messages could only ever name the value
the caller got wrong: the lists were already written down, three times, and
none of them reached the message.
*/

/**
The rejection's message, without the `Error: ` prefix `String` prepends.
*/
function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
Runs `runMain` with the CLI's own argument separator and returns stdout.
*/
async function capture(argv: string[]): Promise<string> {
    const output: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        output.push(String(chunk).trimEnd());
        return true;
    }) as typeof process.stdout.write;
    try {
        await runMain(argv);
    } finally {
        process.stdout.write = originalWrite;
    }
    return output.join("\n");
}

/**
The `--help` rows, as `command -> advertised subcommands`.

Parsed by indentation rather than a pattern: the rows are exactly two spaces
deep, and a regex over them trips `security/detect-unsafe-regex` for no gain.
*/
function advertisedCommands(help: string): Map<string, string[]> {
    const rows = new Map<string, string[]>();
    for (const line of help.split("\n")) {
        if (!line.startsWith("  ") || line.startsWith(" ".repeat(3))) continue;
        const parts = line.trim().split(" ");
        const name = parts.at(0);
        if (name === undefined) continue;
        const choices = parts.slice(1).join(" ");
        rows.set(name, choices.length > 0 ? choices.split("|") : []);
    }
    return rows;
}

/**
Backends that satisfy every family, so dispatch is reached without side effects.
*/
const STUBS = {
    router: {
        run: () => 0,
        ensure: () => 0,
        status: () => ({
            state: "running" as const,
            endpoint: "http://127.0.0.1:4100",
            pid: 1
        }),
        rollback: () => Promise.resolve({ activeGenerationId: "a", retiringGenerationId: null })
    },
    provider: { start: () => 0 },
    hook: { run: () => 0 },
    repo: { bootstrap: () => 0 },
    playtest: { init: () => 0, check: () => 0, conformance: () => 0 },
    install: { install: () => 0 },
    gateway: {
        checkTasks: () => Promise.resolve([]),
        checkTools: () => Promise.resolve([]),
        checkXacpx: () => Promise.resolve([])
    },
    lease: {
        location: "/tmp/run",
        list: () => [],
        release: () => ({ released: true, reason: "released" })
    }
};

/**
The rejection a family gives when it is invoked without a value.

A family that selects on a value answers with the values it accepts, so this
is the message a value is rejected with when the dispatcher never saw it: the
family answered as if it had been called bare.
*/
function bareRejection(command: string): string {
    try {
        runMain([command], STUBS);
    } catch (error: unknown) {
        return messageOf(error);
    }
    throw new Error(`${command} accepted a missing subcommand`);
}

test("a command invoked without its subcommand names the values it accepts", () => {
    // The most likely mistake a caller makes, and the one the CLI answered worst.
    // Five of the six families were reachable with their subcommand omitted, and
    // each fell past its own dispatch to a top-level catch-all that reported it as
    // "not implemented in this migration slice" -- false for every command it
    // named, because `--help` listed them all -- then told the caller to "complete
    // the owning subsystem migration", which is not something a caller can do.
    for (const [command, label, expected] of [
        ["config", "config subcommand", "show, init, set, validate, or import"],
        ["workspaces", "workspaces subcommand", "list, discover, add, remove, enable, or disable"],
        ["render", "render target", "contract or mcp"],
        ["router", "router command", "run, ensure, status, or rollback"],
        ["provider", "provider", "claude, mcode, copilot, or antigravity"],
        ["hook", "hook", "session-start or skill-read"],
        ["repo", "repo subcommand", "bootstrap"],
        ["playtest", "playtest subcommand", "init, check, or conformance"],
        ["lease", "lease subcommand", "list or release"],
        ["gateway", "gateway command", "check-tasks, check-tools, check-xacpx, conversations, external, goals, or goal-tabs"],
        ["xacpx", "xacpx recovery command", "list, inspect, reconcile, inspect-live, reconcile-live, inspect-offline, or reconcile-offline"]
    ] as const) {
        assert.throws(
            () => runMain([command], STUBS),
            (error: unknown) => {
                const message = messageOf(error);
                assert.doesNotMatch(message, /migration slice|owning subsystem/u, `${command} is still reported as an unfinished migration`);
                assert.equal(message, `${label} requires one of: ${expected}`);
                return true;
            },
            `${command} accepted a missing subcommand`
        );
    }
});

test("an unusable value reports what was accepted, not just what was typed", () => {
    for (const [command, label] of [
        ["config", "config subcommand"],
        ["workspaces", "workspaces subcommand"],
        ["render", "render target"],
        ["router", "router command"],
        ["provider", "provider"],
        ["hook", "hook"],
        ["repo", "repo subcommand"],
        ["playtest", "playtest subcommand"],
        ["lease", "lease subcommand"],
        ["gateway", "gateway command"],
        ["xacpx", "xacpx recovery command"]
    ] as const) {
        assert.throws(
            () => runMain([command, "definitely-not-a-command"], STUBS),
            (error: unknown) => {
                const message = messageOf(error);
                assert.equal(message, `unsupported ${label}: definitely-not-a-command (expected one of: ${acceptedList(command)})`);
                // The old wording buried the failure behind an implementation placeholder.
                assert.doesNotMatch(message, /\(missing\)/u);
                return true;
            },
            `${command} accepted an invented value`
        );
    }
});

/**
The values each command family accepts, spelled the way the CLI prints them.
*/
function acceptedList(command: string): string {
    switch (command) {
        case "config": {
            return "show, init, set, validate, or import";
        }
        case "workspaces": {
            return "list, discover, add, remove, enable, or disable";
        }
        case "render": {
            return "contract or mcp";
        }
        case "router": {
            return "run, ensure, status, or rollback";
        }
        case "provider": {
            return "claude, mcode, copilot, or antigravity";
        }
        case "hook": {
            return "session-start or skill-read";
        }
        case "repo": {
            return "bootstrap";
        }
        case "playtest": {
            return "init, check, or conformance";
        }
        case "lease": {
            return "list or release";
        }
        case "gateway": {
            return "check-tasks, check-tools, check-xacpx, conversations, external, goals, or goal-tabs";
        }
        case "xacpx": {
            return "list, inspect, reconcile, inspect-live, reconcile-live, inspect-offline, or reconcile-offline";
        }
        default: {
            throw new Error(`no accepted list for ${command}`);
        }
    }
}

test("an unknown command lists the families instead of blaming a migration", () => {
    assert.throws(
        () => runMain(["definitely-not-a-command"], STUBS),
        (error: unknown) => {
            assert.equal(
                messageOf(error),
                "unsupported command: definitely-not-a-command (expected one of: check, config, workspaces, render, router, provider, hook, repo, diagnostics, qualify, playtest, install, lease, gateway, or xacpx)"
            );
            return true;
        }
    );
});

test("help advertises exactly what each command accepts", async () => {
    // The help text was a hand-typed literal repeating the subcommands a third
    // time, with nothing tying it to the validators -- which is how `render` could
    // be listed here while the catch-all called it unimplemented. This asserts
    // the link through the real dispatch path: a value the help shows must not be
    // rejected as unsupported, and a value it does not show must be.
    const rows = advertisedCommands(await capture(["--", "--help"]));
    assert.deepEqual(rows.keys().toArray(), [
        "check",
        "config",
        "workspaces",
        "render",
        "router",
        "provider",
        "hook",
        "repo",
        "diagnostics",
        "qualify",
        "playtest",
        "install",
        "lease",
        "gateway",
        "xacpx"
    ]);

    for (const [command, choices] of rows) {
        // The rejection the family gives when it is called bare: the values it
        // accepts. A value that is rejected with that same message was ignored.
        const bare = choices.length > 0 ? bareRejection(command) : null;
        for (const choice of choices) {
            let failure: unknown;
            try {
                await runMain([command, choice], STUBS);
            } catch (error: unknown) {
                failure = error;
            }
            if (failure === undefined) continue;
            const message = messageOf(failure);
            // A value the help shows must be a value the family accepts: it is
            // never an unsupported value, and it is never ignored in favour of the
            // family's own list of values.
            //
            // A family inside a family -- `gateway external` -- may still ask for
            // a further choice. That rejection names the family it belongs to, not
            // the family it was reached through, and it is not a rejection of the
            // value the help advertised.
            assert.doesNotMatch(message, /unsupported /u, `--help advertises '${command} ${choice}' but dispatch rejects it as unsupported`);
            assert.notEqual(message, bare, `--help advertises '${command} ${choice}' but dispatch ignored it`);
        }
        // A value the help does not show is still a rejection -- but only for a
        // family that selects on one. `check` and `install` take no subcommand, and
        // `install` forwards its arguments, so neither has a set to be outside of.
        if (choices.length > 0)
            assert.throws(
                () => runMain([command, "not-advertised"], STUBS),
                /unsupported |requires one of/u,
                `${command} accepted an unadvertised value`
            );
    }
});

test("help shows required and optional arguments for every render target", async () => {
    const help = await capture(["--", "--help"]);
    for (const [target, required, optional] of [
        ["contract", "--output <file>", "[--subagents-dir <dir>] [--root-config <file>] [--contract <file>] [--check]"],
        ["mcp", "--mcp-source <toml> --output <file>", "[--check]"]
    ] as const) {
        assert.ok(help.includes(`    ${target} ${required}\n      ${optional}`), `help omits ${target} arguments`);
    }
    assert.match(help, /Defaults \(checkout-relative\): --subagents-dir \.rulesync\/subagents,[\s\S]*--contract config\/execution-contract\.json\./u);
    assert.match(help, /--mcp-source expects Codex TOML generated from the RuleSync MCP catalog/u);
});

test("help discloses the provider and hook vocabularies", async () => {
    // Both families used to render a bare `<name>`, so their accepted values were
    // discoverable only by running a command and reading the error.
    const help = await capture(["--", "--help"]);
    assert.match(help, / {2}provider claude\|mcode\|copilot\|antigravity/u);
    assert.match(help, / {2}hook session-start\|skill-read/u);
    assert.doesNotMatch(help, / {2}provider <name>/u);
    assert.doesNotMatch(help, / {2}hook <name>/u);
});

test("help documents the gateway's external family", async () => {
    // `external` is a family inside the gateway family: the row names it as a
    // value of `gateway`, and the section names what that family accepts. The
    // row alone would leave a reader guessing which of the two levels the
    // subcommands belong to.
    const help = await capture(["--", "--help"]);
    assert.match(help, / {2}gateway check-tasks\|check-tools\|check-xacpx\|conversations\|external/u);
    for (const subcommand of EXTERNAL_SUBCOMMANDS) assert.ok(help.includes(`external ${subcommand}`), `help omits gateway external ${subcommand}`);
    for (const flag of ["--conversation", "--role", "--workspace", "--rebind"]) assert.ok(help.includes(flag), `help omits ${flag}`);
});

test("goal recovery CLI requires a settlement note and reads the exact archived clear", async (t) => {
    const key = "a".repeat(64);
    assert.throws(() => runMain(["gateway", "goals", "clear", "--record", key, "--revision", "4"], STUBS), /requires a settlement note/u);
    const output: string[] = [];
    t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
        output.push(String(chunk));
        return true;
    });
    const result = await runMain(["gateway", "goals", "last-clear", "--record", key], {
        gateway: {
            ...STUBS.gateway,
            goalLastClear(recordKey) {
                assert.equal(recordKey, key);
                return null;
            }
        }
    });
    assert.equal(result, 0);
    assert.deepEqual(JSON.parse(output.join("")), { ok: true, receipt: null });
});

test("goal probe CLI reads only the operator's receipt projection", async (t) => {
    const help = await capture(["--", "--help"]);
    assert.match(help, /goals probes/u);
    assert.throws(() => runMain(["gateway", "goals", "probes", "unexpected"], STUBS), /goals probes does not accept arguments/u);
    const probes = [
        {
            role: "orchestrator",
            probeId: "5fa375e6-06a6-4d2a-9d24-13d7de70ed1f",
            issuedAt: "2026-12-03T12:00:00.000Z",
            expiresAt: "2026-12-03T12:01:00.000Z",
            claimedAt: "2026-12-03T12:00:01.000Z",
            widgetBridgeOutcome: "acknowledged" as const,
            widgetReportedAt: "2026-12-03T12:00:02.000Z",
            hostDelivery: "not_observed" as const
        }
    ];
    const output: string[] = [];
    t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
        output.push(String(chunk));
        return true;
    });
    assert.equal(
        await runMain(["gateway", "goals", "probes"], {
            gateway: { ...STUBS.gateway, goalProbes: () => probes }
        }),
        0
    );
    assert.deepEqual(JSON.parse(output.join("")), { ok: true, probes });
});

test("gateway task check fails for absent or unqualified surfaces", async () => {
    for (const [roles, expected] of [
        [[], 1],
        [
            [
                {
                    role: "orchestrator",
                    surface: "combined" as const,
                    status: "method-not-found" as const
                }
            ],
            1
        ],
        [
            [
                {
                    role: "orchestrator",
                    surface: "combined" as const,
                    status: "ok" as const
                }
            ],
            0
        ],
        [
            [
                {
                    role: "orchestrator",
                    surface: "combined" as const,
                    status: "not-advertised" as const
                },
                {
                    role: "orchestrator",
                    surface: "local-commands" as const,
                    status: "ok" as const
                }
            ],
            1
        ]
    ] as const) {
        const output: string[] = [];
        const originalWrite = process.stdout.write;
        process.stdout.write = ((chunk: string | Uint8Array) => {
            output.push(String(chunk));
            return true;
        }) as typeof process.stdout.write;
        try {
            assert.equal(
                await runMain(["gateway", "check-tasks"], {
                    gateway: {
                        ...STUBS.gateway,
                        checkTasks: () => Promise.resolve(roles)
                    }
                }),
                expected
            );
            assert.deepEqual(JSON.parse(output.join("")), {
                ok: expected === 0,
                roles
            });
        } finally {
            process.stdout.write = originalWrite;
        }
    }
    assert.throws(() => runMain(["gateway", "check-tasks", "extra"], STUBS), /do not accept positional arguments/u);
});

test("gateway tool check reports incomplete and complete live inventories", async () => {
    for (const status of ["delegation-unavailable", "contract-mismatch", "ok"] as const) {
        const roles = [
            {
                role: "orchestrator",
                status,
                expectedTools: ["filesystem__read_text_file"],
                actualTools: ["filesystem__read_text_file"],
                missingTools: [],
                unexpectedTools: [],
                unpublishedContractServers: status === "delegation-unavailable" ? ["xacpx"] : [],
                missingDelegationTools: status === "delegation-unavailable" ? ["delegate_request"] : [],
                ...(status === "contract-mismatch" && { reason: "MCP resource content does not match the approved static UI" })
            }
        ];
        const output: string[] = [];
        const originalWrite = process.stdout.write;
        process.stdout.write = ((chunk: string | Uint8Array) => {
            output.push(String(chunk));
            return true;
        }) as typeof process.stdout.write;
        try {
            assert.equal(
                await runMain(["gateway", "check-tools"], {
                    gateway: {
                        ...STUBS.gateway,
                        checkTools: () => Promise.resolve(roles)
                    }
                }),
                status === "ok" ? 0 : 1
            );
            assert.deepEqual(JSON.parse(output.join("")), {
                ok: status === "ok",
                roles
            });
        } finally {
            process.stdout.write = originalWrite;
        }
    }
});

test("gateway scoped XACPX check reports actual qualification rather than discovery", async () => {
    for (const status of ["scoped-call-failed", "unexpected-task-list", "ok"] as const) {
        const roles = [{ role: "orchestrator", status }];
        const output: string[] = [];
        const originalWrite = process.stdout.write;
        process.stdout.write = ((chunk: string | Uint8Array) => {
            output.push(String(chunk));
            return true;
        }) as typeof process.stdout.write;
        try {
            assert.equal(
                await runMain(["gateway", "check-xacpx"], {
                    gateway: {
                        ...STUBS.gateway,
                        checkXacpx: () => Promise.resolve(roles)
                    }
                }),
                status === "ok" ? 0 : 1
            );
            assert.deepEqual(JSON.parse(output.join("")), {
                ok: status === "ok",
                roles
            });
        } finally {
            process.stdout.write = originalWrite;
        }
    }
});
