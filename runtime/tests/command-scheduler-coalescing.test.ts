import assert from "node:assert/strict";
import test from "node:test";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";

function result(): CommandResult {
    return {
        commandId: "build",
        status: "succeeded",
        exitCode: 0,
        durationMs: 1,
        stdout: "build result",
        stderr: "",
        outputTruncated: false
    };
}

function request(overrides: Partial<ScheduledCommand> = {}): ScheduledCommand {
    return {
        workspace: "/workspace/a",
        commandId: "build",
        signal: new AbortController().signal,
        timeoutMs: 5000,
        authorize() {},
        acquire: () => ({ noteCommand() {}, release() {} }),
        inputObservation: {
            coalescingKey: "approved-revision-and-semantics",
            revision: async () => "inputs-a"
        },
        run: async () => result(),
        ...overrides
    };
}

test("equivalent independent subscribers share one execution and no completed-result cache", async () => {
    const scheduler = new CommandScheduler();
    const running = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    let launches = 0;
    let acquisitions = 0;
    let releases = 0;
    const shared = request({
        acquire: () => {
            acquisitions++;
            return {
                noteCommand() {},
                release() {
                    releases++;
                }
            };
        },
        run: () => {
            launches++;
            running.resolve();
            return finish.promise;
        }
    });
    const first = scheduler.submit(shared);
    await running.promise;
    const second = scheduler.submit({
        ...shared,
        signal: new AbortController().signal,
        observeScheduling: (event) => {
            if (event === "join") joined.resolve();
        }
    });
    try {
        await joined.promise;
        assert.equal(launches, 1);
        assert.equal(acquisitions, 1);
        assert.equal(releases, 0);
        assert.deepEqual(scheduler.snapshot(), {
            activeExecutions: 1,
            activeSubscribers: 2,
            queuedRequests: 0,
            quarantinedWorkspaces: 0,
            executionStarts: 1,
            joinedRequests: 1
        });
    } finally {
        finish.resolve(result());
    }
    const outcomes = await Promise.all([first, second]);
    assert.deepEqual(outcomes[0], outcomes[1]);
    assert.equal(outcomes[0]?.result.inputFreshness, "unchanged");
    assert.equal(releases, 1);
    assert.equal((await scheduler.submit(shared)).result.status, "succeeded");
    assert.equal(launches, 2);
    assert.deepEqual(scheduler.snapshot(), {
        activeExecutions: 0,
        activeSubscribers: 0,
        queuedRequests: 0,
        quarantinedWorkspaces: 0,
        executionStarts: 2,
        joinedRequests: 1
    });
});

test("cancelling the first subscriber does not cancel or unlock another subscriber's execution", async () => {
    const scheduler = new CommandScheduler();
    const firstController = new AbortController();
    const running = Promise.withResolvers<AbortSignal>();
    const joined = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    let isReleased = false;
    const first = scheduler.submit(
        request({
            signal: firstController.signal,
            acquire: () => ({
                noteCommand() {},
                release() {
                    isReleased = true;
                }
            }),
            run: (signal) => {
                running.resolve(signal);
                return finish.promise;
            }
        })
    );
    const processSignal = await running.promise;
    const second = scheduler.submit(
        request({
            run: async () => {
                throw new Error("joined execution must not start again");
            },
            observeScheduling: (event) => {
                if (event === "join") joined.resolve();
            }
        })
    );
    try {
        await joined.promise;
        firstController.abort();
        assert.equal((await first).result.status, "cancelled");
        assert.equal(processSignal.aborted, false);
        assert.equal(isReleased, false);
    } finally {
        finish.resolve(result());
    }
    assert.equal((await second).result.status, "succeeded");
    assert.equal(isReleased, true);
});

test("last subscriber cancellation retains the guard until verified process settlement", async () => {
    const scheduler = new CommandScheduler();
    const controller = new AbortController();
    const running = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<CommandResult>();
    let isReleased = false;
    let isSettled = false;
    const pending = scheduler
        .submit(
            request({
                signal: controller.signal,
                acquire: () => ({
                    noteCommand() {},
                    release() {
                        isReleased = true;
                    }
                }),
                run: (signal) => {
                    running.resolve(signal);
                    return finish.promise;
                }
            })
        )
        .then((outcome) => {
            isSettled = true;
            return outcome;
        });
    const signal = await running.promise;
    controller.abort();
    assert.equal(signal.aborted, true);
    assert.equal(isReleased, false);
    assert.equal(isSettled, false);
    finish.resolve({ ...result(), status: "cancelled", exitCode: null });
    assert.equal((await pending).result.status, "cancelled");
    assert.equal(isReleased, true);
});

for (const revision of ["inputs-b", null]) {
    test(`different or unverified input revision (${revision}) queues a fresh execution`, async () => {
        const scheduler = new CommandScheduler();
        const running = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<CommandResult>();
        let observedRevision: string | null = "inputs-a";
        let launches = 0;
        const first = scheduler.submit(
            request({
                inputObservation: {
                    coalescingKey: "approved-revision-and-semantics",
                    revision: async () => observedRevision
                },
                run: () => {
                    launches++;
                    running.resolve();
                    return finish.promise;
                }
            })
        );
        await running.promise;
        observedRevision = revision;
        const second = scheduler.submit(
            request({
                inputObservation: {
                    coalescingKey: "approved-revision-and-semantics",
                    revision: async () => revision
                },
                run: async () => {
                    launches++;
                    return result();
                }
            })
        );
        finish.resolve(result());
        assert.equal((await first).result.inputFreshness, revision === null ? "unverified" : "changed");
        assert.equal((await second).result.status, "succeeded");
        assert.equal(launches, 2);
    });
}

test("an unverified start revision preserves its reason and skips a redundant end scan", async () => {
    const scheduler = new CommandScheduler();
    let observations = 0;
    const outcome = await scheduler.submit(
        request({
            inputObservation: {
                coalescingKey: "approved-revision-and-semantics",
                revision: async () => {
                    observations++;
                    return null;
                },
                failure: () => "byte_limit"
            }
        })
    );
    assert.equal(outcome.result.status, "succeeded");
    assert.equal(outcome.result.inputFreshness, "unverified");
    assert.equal(outcome.result.inputObservationFailure, "byte_limit");
    assert.equal(observations, 1);
});

test("different trusted execution semantics and unauthorized requests never join", async () => {
    const scheduler = new CommandScheduler();
    const running = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    let launches = 0;
    const first = scheduler.submit(
        request({
            run: () => {
                launches++;
                running.resolve();
                return finish.promise;
            }
        })
    );
    await running.promise;
    try {
        const denied = await scheduler.submit(
            request({
                authorize() {
                    throw new Error("revoked");
                },
                run: async () => {
                    throw new Error("unauthorized execution");
                }
            })
        );
        assert.equal(denied.result.status, "infrastructure_error");
        const different = scheduler.submit(
            request({
                inputObservation: {
                    coalescingKey: "different-approved-policy",
                    revision: async () => "inputs-a"
                },
                run: async () => {
                    launches++;
                    return result();
                }
            })
        );
        finish.resolve(result());
        await Promise.all([first, different]);
        assert.equal(launches, 2);
    } finally {
        finish.resolve(result());
    }
});

test("scheduler shutdown rejects new work and waits for the shared process and pending observations", async () => {
    const scheduler = new CommandScheduler();
    const running = Promise.withResolvers<AbortSignal>();
    const joined = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    const observing = Promise.withResolvers<AbortSignal>();
    const finishObservation = Promise.withResolvers<string>();
    let releases = 0;
    let launches = 0;
    const first = scheduler.submit(
        request({
            acquire: () => ({
                noteCommand() {},
                release(verified) {
                    assert.equal(verified, true);
                    releases++;
                }
            }),
            run: (signal) => {
                launches++;
                running.resolve(signal);
                return finish.promise;
            }
        })
    );
    const processSignal = await running.promise;
    const second = scheduler.submit(
        request({
            observeScheduling: (event) => {
                if (event === "join") joined.resolve();
            }
        })
    );
    await joined.promise;
    const checking = scheduler.submit(
        request({
            inputObservation: {
                coalescingKey: "approved-revision-and-semantics",
                revision: async (signal) => {
                    observing.resolve(signal);
                    return finishObservation.promise;
                }
            }
        })
    );
    const observationSignal = await observing.promise;
    const queued = scheduler.submit(request({ commandId: "test" }));
    let isClosed = false;
    const closing = scheduler.close();
    assert.equal(scheduler.close(), closing);
    void closing.then(() => {
        isClosed = true;
    });
    try {
        assert.equal(processSignal.aborted, true);
        assert.equal(observationSignal.aborted, true);
        assert.equal((await queued).result.status, "cancelled");
        assert.equal((await checking).result.status, "cancelled");
        assert.equal((await first).result.status, "cancelled");
        assert.equal((await scheduler.submit(request())).result.status, "cancelled");
        assert.equal(releases, 0);
        assert.equal(isClosed, false);
        finish.resolve({ ...result(), status: "cancelled", exitCode: null });
        assert.equal((await second).result.status, "cancelled");
        assert.equal(releases, 1);
        assert.equal(isClosed, false);
        finishObservation.resolve("inputs-a");
        await closing;
        assert.equal(isClosed, true);
        assert.equal(launches, 1);
        assert.equal(scheduler.snapshot().activeExecutions, 0);
        assert.equal(scheduler.snapshot().queuedRequests, 0);
    } finally {
        finish.resolve(result());
        finishObservation.resolve("inputs-a");
        await closing;
    }
});

test("completion observes inputs only under a surviving authorized subscriber", async () => {
    const scheduler = new CommandScheduler();
    const firstController = new AbortController();
    const running = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    let isRevoked = false;
    let firstObservations = 0;
    let secondObservations = 0;
    const first = scheduler.submit(
        request({
            signal: firstController.signal,
            authorize() {
                if (isRevoked) throw new Error("grant revoked");
            },
            inputObservation: {
                coalescingKey: "approved-revision-and-semantics",
                revision: async () => {
                    firstObservations++;
                    if (isRevoked) throw new Error("revoked observer was invoked");
                    return "inputs-a";
                }
            },
            run: () => {
                running.resolve();
                return finish.promise;
            }
        })
    );
    await running.promise;
    const second = scheduler.submit(
        request({
            inputObservation: {
                coalescingKey: "approved-revision-and-semantics",
                revision: async () => {
                    secondObservations++;
                    return "inputs-a";
                }
            },
            observeScheduling: (event) => {
                if (event === "join") joined.resolve();
            }
        })
    );
    try {
        await joined.promise;
        isRevoked = true;
        firstController.abort();
        assert.equal((await first).result.status, "cancelled");
    } finally {
        finish.resolve(result());
    }
    const survivor = await second;
    assert.equal(survivor.result.status, "succeeded");
    assert.equal(survivor.result.inputFreshness, "unchanged");
    assert.equal(firstObservations, 1);
    assert.equal(secondObservations, 2);
});

test("revocation during the final input observation cannot certify freshness", async () => {
    const scheduler = new CommandScheduler();
    const controller = new AbortController();
    const running = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<CommandResult>();
    const observing = Promise.withResolvers<AbortSignal>();
    const completeObservation = Promise.withResolvers<string>();
    let firstObservations = 0;
    const first = scheduler.submit(
        request({
            signal: controller.signal,
            inputObservation: {
                coalescingKey: "approved-revision-and-semantics",
                revision: async (signal) => {
                    if (++firstObservations === 1) return "inputs-a";
                    observing.resolve(signal);
                    return completeObservation.promise;
                }
            },
            run: () => {
                running.resolve();
                return finish.promise;
            }
        })
    );
    await running.promise;
    const second = scheduler.submit(
        request({
            observeScheduling: (event) => {
                if (event === "join") joined.resolve();
            }
        })
    );
    try {
        await joined.promise;
        finish.resolve(result());
        const signal = await observing.promise;
        controller.abort();
        assert.equal(signal.aborted, true);
        assert.equal((await first).result.status, "cancelled");
    } finally {
        finish.resolve(result());
        completeObservation.resolve("inputs-a");
    }
    const survivor = await second;
    assert.equal(survivor.result.status, "succeeded");
    assert.equal(survivor.result.inputFreshness, "unverified");
    assert.equal(survivor.result.inputObservationFailure, "observation_cancelled");
});
