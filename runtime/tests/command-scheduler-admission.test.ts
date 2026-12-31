import assert from "node:assert/strict";
import test from "node:test";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";

function result(commandId: string, status: CommandResult["status"] = "succeeded"): CommandResult {
    return {
        commandId,
        status,
        exitCode: status === "succeeded" ? 0 : null,
        durationMs: 1,
        stdout: "",
        stderr: "",
        outputTruncated: false
    };
}

function request(workspace: string, commandId: string, overrides: Partial<ScheduledCommand> = {}): ScheduledCommand {
    return {
        workspace,
        commandId,
        signal: new AbortController().signal,
        timeoutMs: 5000,
        authorize() {},
        acquire: () => ({ noteCommand() {}, release() {} }),
        run: async () => result(commandId),
        ...overrides
    };
}

test("overlapping workspaces queue fairly while disjoint workspaces proceed", async () => {
    const scheduler = new CommandScheduler();
    const finish = Promise.withResolvers<CommandResult>();
    const launches: string[] = [];
    const first = scheduler.submit(
        request("/workspace/a", "build", {
            run: () => {
                launches.push("build");
                return finish.promise;
            }
        })
    );
    const second = scheduler.submit(
        request("/workspace/a/subdir", "test", {
            run: async () => {
                launches.push("test");
                return result("test");
            }
        })
    );
    const third = scheduler.submit(
        request("/workspace/a", "lint", {
            run: async () => {
                launches.push("lint");
                return result("lint");
            }
        })
    );
    const disjoint = scheduler.submit(
        request("/workspace/b", "other", {
            run: async () => {
                launches.push("other");
                return result("other");
            }
        })
    );
    try {
        assert.equal((await disjoint).result.status, "succeeded");
        assert.deepEqual(launches, ["build", "other"]);
    } finally {
        finish.resolve(result("build"));
    }
    await Promise.all([first, second, third]);
    assert.deepEqual(launches, ["build", "other", "test", "lint"]);
});

test("queued cancellation and revocation do not launch another subprocess", async () => {
    const scheduler = new CommandScheduler();
    const finish = Promise.withResolvers<CommandResult>();
    const first = scheduler.submit(
        request("/workspace/a", "build", {
            run: () => finish.promise
        })
    );
    const controller = new AbortController();
    let launches = 0;
    let isRevoked = false;
    const cancelled = scheduler.submit(
        request("/workspace/a", "test", {
            signal: controller.signal,
            run: async () => {
                launches++;
                return result("test");
            }
        })
    );
    const revocable = scheduler.submit(
        request("/workspace/a", "lint", {
            authorize: () => {
                if (isRevoked) throw new Error("revoked");
            },
            run: async () => {
                launches++;
                return result("lint");
            }
        })
    );
    try {
        controller.abort();
        isRevoked = true;
        assert.equal((await cancelled).result.status, "cancelled");
    } finally {
        finish.resolve(result("build"));
    }
    await first;
    assert.equal((await revocable).result.status, "infrastructure_error");
    assert.equal(launches, 0);
});

test("workspace verification history must settle before command lease release", async () => {
    const scheduler = new CommandScheduler();
    const observations: string[] = [];
    const releases: (boolean | undefined)[] = [];
    const acquire = () => ({
        noteCommand() {},
        release(isVerified?: boolean) {
            releases.push(isVerified);
        }
    });
    const beginWorkspaceCommand =
        (workspace: string) =>
        ({ mayHaveChanged }: { mayHaveChanged: boolean }) => {
            if (!mayHaveChanged) {
                return;
            }

            observations.push(workspace);
            throw new Error("verification record is unavailable");
        };
    const changed = await scheduler.submit(
        request("/workspace/a", "build", {
            acquire,
            beginWorkspaceCommand
        })
    );
    assert.equal(changed.result.status, "infrastructure_error");
    assert.equal(changed.cleanupVerified, false);
    assert.deepEqual(scheduler.workspaceActivity("/workspace/a").quarantinedWorkspaces, ["/workspace/a"]);
    const unchanged = await scheduler.submit(
        request("/workspace/b", "test", {
            acquire,
            beginWorkspaceCommand,
            inputObservation: {
                coverage: { version: 1, roots: ["."], excluded: [] },
                revision: async () => "a".repeat(64)
            }
        })
    );
    assert.equal(unchanged.result.status, "succeeded");
    assert.equal(unchanged.cleanupVerified, true);
    assert.deepEqual(observations, ["/workspace/a"]);
    assert.deepEqual(releases, [false, true]);
});

test("uncertain execution cleanup prevents conflicting launches, not disjoint work", async () => {
    const scheduler = new CommandScheduler();
    const finish = Promise.withResolvers<CommandResult>();
    const releases: (boolean | undefined)[] = [];
    const first = scheduler.submit(
        request("/workspace/a", "build", {
            acquire: () => ({
                noteCommand() {},
                release: (verified) => {
                    releases.push(verified);
                }
            }),
            run: async (_signal, _lease, uncertain) => {
                const outcome = await finish.promise;
                uncertain();
                return outcome;
            }
        })
    );
    let conflictLaunches = 0;
    const conflicting = scheduler.submit(
        request("/workspace/a/subdir", "test", {
            run: async () => {
                conflictLaunches++;
                return result("test");
            }
        })
    );
    finish.resolve(result("build", "failed"));
    assert.equal((await first).cleanupVerified, false);
    assert.deepEqual(releases, [false]);
    const conflict = await conflicting;
    assert.equal(conflict.result.status, "infrastructure_error");
    assert.equal(conflict.noProcessLaunched, true);
    assert.equal(conflictLaunches, 0);
    assert.equal((await scheduler.submit(request("/workspace/b", "other"))).result.status, "succeeded");
});

test("only a verified prelaunch rejection carries no-process proof", async () => {
    const scheduler = new CommandScheduler();
    let launches = 0;
    const denied = await scheduler.submit(
        request("/workspace/a", "test", {
            acquire: () => null,
            run: async () => {
                launches += 1;
                return result("test");
            }
        })
    );
    assert.equal(denied.result.status, "infrastructure_error");
    assert.equal(denied.cleanupVerified, true);
    assert.equal(denied.noProcessLaunched, true);
    const ambiguous = await scheduler.submit(
        request("/workspace/b", "test", {
            run: async () => {
                launches += 1;
                return result("test", "infrastructure_error");
            }
        })
    );
    assert.equal(ambiguous.result.status, "infrastructure_error");
    assert.equal(ambiguous.noProcessLaunched, undefined);
    assert.equal(launches, 1);
});

test("read-only inspection does not wait for or acquire a mutation guard", async () => {
    const scheduler = new CommandScheduler();
    const running = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    const first = scheduler.submit(
        request("/workspace/a", "build", {
            run: () => {
                running.resolve();
                return finish.promise;
            }
        })
    );
    await running.promise;
    let acquisitions = 0;
    const inspect = () =>
        scheduler.submit(
            request("/workspace/a", "git_status", {
                readOnly: true,
                acquire: () => {
                    acquisitions++;
                    return null;
                }
            })
        );
    try {
        const [status, diff] = await Promise.all([inspect(), inspect()]);
        assert.equal(status.result.status, "succeeded");
        assert.equal(diff.result.status, "succeeded");
        assert.equal(acquisitions, 0);
    } finally {
        finish.resolve(result("build"));
        await first;
    }
});

test("read-only inspection remains available for recovery of an uncertain writer", async () => {
    const scheduler = new CommandScheduler();
    const workspace = "/workspace/a";
    const failed = await scheduler.submit(
        request(workspace, "build", {
            run: async (_signal, _lease, uncertain) => {
                uncertain();
                return result("build", "failed");
            }
        })
    );
    assert.equal(failed.cleanupVerified, false);
    assert.equal((await scheduler.submit(request(workspace, "build"))).result.status, "infrastructure_error");
    const inspection = await scheduler.submit(
        request(workspace, "git_status", {
            readOnly: true,
            acquire: () => {
                throw new Error("inspection must not acquire a mutation lease");
            }
        })
    );
    assert.equal(inspection.result.status, "succeeded");
});

test("a quiescing scheduler finishes running work and launches nothing new", async () => {
    const scheduler = new CommandScheduler();
    const finish = Promise.withResolvers<CommandResult>();
    const launched = Promise.withResolvers<void>();
    const launches: string[] = [];
    const observation = {
        coalescingKey: "test",
        revision: async () => "revision-1"
    };
    const running = scheduler.submit(
        request("/workspace/a", "test", {
            inputObservation: observation,
            run: () => {
                launches.push("test");
                launched.resolve();
                return finish.promise;
            }
        })
    );
    // Queued behind the running writer when the drain begins.
    const queued = scheduler.submit(
        request("/workspace/a", "lint", {
            run: async () => {
                launches.push("lint");
                return result("lint");
            }
        })
    );
    await launched.promise;
    scheduler.quiesce();
    const notStarted = await queued;
    assert.equal(notStarted.result.status, "infrastructure_error");
    assert.equal(
        notStarted.result.stderr,
        "Command not started: the service that runs commands is being replaced by an installation. Nothing ran; resubmit it once the installation finishes."
    );
    assert.equal(notStarted.cleanupVerified, true);
    // A disjoint workspace would otherwise launch at once.
    const disjoint = await scheduler.submit(request("/workspace/b", "build"));
    assert.equal(
        disjoint.result.stderr,
        "Command not started: the service that runs commands is being replaced by an installation. Nothing ran; resubmit it once the installation finishes."
    );
    // An equivalent request still joins the running execution.
    const joining = Promise.withResolvers<void>();
    const joined = scheduler.submit(
        request("/workspace/a", "test", {
            inputObservation: observation,
            observeScheduling: (event) => {
                if (event === "join") joining.resolve();
            }
        })
    );
    await joining.promise;
    const draining = scheduler.quiescence();
    assert.equal(draining.quiescent, false);
    assert.equal(draining.activeExecutions, 1);
    assert.ok(draining.latestDeadline !== null);
    finish.resolve(result("test"));
    assert.equal((await running).result.status, "succeeded");
    assert.equal((await joined).result.status, "succeeded");
    assert.deepEqual(launches, ["test"]);
    assert.deepEqual(scheduler.quiescence(), {
        quiescent: true,
        activeExecutions: 0,
        latestDeadline: null
    });
    scheduler.resume();
    assert.equal(scheduler.quiescence().quiescent, false);
    assert.equal((await scheduler.submit(request("/workspace/b", "build"))).result.status, "succeeded");
});
