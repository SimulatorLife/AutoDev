import assert from "node:assert/strict";
import { stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    effectiveStateFile,
    getDefaultPersistenceManager,
    PERSISTED_STATE_SCHEMA,
    restoreProviderTelemetrySection,
    RouterPersistence,
    serializeRouterState,
    setDefaultPersistenceManager,
    type StateProviderTelemetryEntry
} from "@simulatorlife/autodev-runtime/router/persistence";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

/**
A provider's telemetry as the router starts it: nothing observed yet.
*/
function emptyTelemetry(): StateProviderTelemetryEntry {
    return {
        attempts: 0,
        successes: 0,
        failures: 0,
        skipped: 0,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastFailureClass: null,
        lastFailure: null,
        lastCheck: null
    };
}

test("shared error formatting preserves Error and non-Error details", () => {
    assert.equal(errorMessage(new Error("disk failure")), "disk failure");
    assert.equal(errorMessage("disk failure"), "disk failure");
    assert.equal(errorMessage({ code: "EIO" }), "[object Object]");
});

test("effectiveStateFile resolves custom, environment, or default path", () => {
    assert.equal(effectiveStateFile("/custom/file.json"), "/custom/file.json");

    const origEnvironment = process.env.CODEX_ROUTER_STATE_FILE;
    try {
        process.env.CODEX_ROUTER_STATE_FILE = "/env/path.json";
        assert.equal(effectiveStateFile(), "/env/path.json");
        assert.equal(new RouterPersistence().getStateFile(), "/env/path.json");
        assert.equal(new RouterPersistence({ stateFile: " ".repeat(3) }).getStateFile(), "/env/path.json");
    } finally {
        if (origEnvironment === undefined) {
            delete process.env.CODEX_ROUTER_STATE_FILE;
        } else {
            process.env.CODEX_ROUTER_STATE_FILE = origEnvironment;
        }
    }
});

test("RouterPersistence resolves explicit, configured, and dynamic state files", () => {
    const configured = new RouterPersistence({
        stateFile: "  /configured/state.json  "
    });
    assert.equal(configured.getStateFile(), "/configured/state.json");
    assert.equal(configured.getStateFile("  /override/state.json  "), "/override/state.json");
    assert.equal(configured.getStateFile(" ".repeat(3)), "/configured/state.json");

    let callbackCalls = 0;
    const dynamic = new RouterPersistence({
        stateFile: () => `/configured/state-${++callbackCalls}.json`
    });
    assert.equal(dynamic.getStateFile(), "/configured/state-1.json");
    assert.equal(dynamic.getStateFile("/override/state.json"), "/override/state.json");
    assert.equal(callbackCalls, 1);

    assert.equal(new RouterPersistence({ stateFile: () => "" }).getStateFile(), "", "a configured callback's result is returned verbatim");
});

test("RouterPersistence serialize produces valid envelope with schema and timestamp", () => {
    const persistence = new RouterPersistence({
        getSnapshot: () => ({
            roleAssignments: { codex: { orchestrator: { priority: "disabled", model: null } } },
            disabledProviders: ["claude"],
            concurrency: { total: 5 }
        })
    });

    const serialized = persistence.serialize();
    const parsed = JSON.parse(serialized);

    assert.equal(parsed.schema, `${PERSISTED_STATE_SCHEMA}-v4`);
    assert.ok(typeof parsed.updatedAt === "string");
    assert.deepEqual(parsed.roleAssignments, { codex: { orchestrator: { priority: "disabled", model: null } } });
    assert.deepEqual(parsed.disabledProviders, ["claude"]);
    assert.deepEqual(parsed.concurrency, { total: 5 });

    // Custom snapshot overrides
    const custom = persistence.serialize({ customField: 42 });
    assert.equal(JSON.parse(custom).customField, 42);
});

test("RouterPersistence persistNow writes atomically with mode 0o600", async () => {
    const testFile = join(tmpdir(), `autodev-persistence-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

    try {
        const persistence = new RouterPersistence({
            stateFile: testFile,
            getSnapshot: () => ({ subagents: { total: 3 } })
        });

        assert.equal(persistence.getUpdatedAt(), null);
        assert.equal(await persistence.persistNow(), true);

        assert.ok(persistence.getUpdatedAt() !== null);

        const fileStat = await stat(testFile);
        assert.ok(fileStat.isFile());
        // Mode should be 0o600 (modulo umask on some OSes, permissions check lower 9 bits)
        const mode = fileStat.mode & 0o777;
        assert.equal(mode, 0o600);

        // Verify content
        const loaded = new RouterPersistence({ stateFile: testFile });
        const ok = loaded.load();
        assert.equal(ok, true);
        assert.ok(loaded.getUpdatedAt() !== null);
    } finally {
        try {
            await unlink(testFile);
        } catch {
            /*
      ignore
      */
        }
    }
});

test("RouterPersistence reports failed writes to state-changing callers", async (t) => {
    const blocker = join(tmpdir(), "autodev-persistence-failure-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    await writeFile(blocker, "a file, so nothing can be written beneath it");
    t.after(async () => {
        try {
            await unlink(blocker);
        } catch {
            /*
      ignore
            */
        }
    });
    const persistence = new RouterPersistence({
        stateFile: join(blocker, "state.json"),
        getSnapshot: () => ({ control: true })
    });
    assert.equal(await persistence.persistNow(), false);
    assert.equal(persistence.getUpdatedAt(), null);
});

test("RouterPersistence load validates schema and dispatches sections", async () => {
    const testFile = join(tmpdir(), `autodev-persistence-load-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

    try {
        // Non-existent file returns false
        const persistence = new RouterPersistence({ stateFile: testFile });
        assert.equal(persistence.load(), false);

        // Invalid JSON returns false
        await writeFile(testFile, "not-valid-json", "utf8");
        assert.equal(persistence.load(), false);

        // Non-matching schema returns false
        await writeFile(testFile, JSON.stringify({ schema: "other-schema", subagents: { total: 1 } }), "utf8");
        assert.equal(persistence.load(), false);

        // Valid state file loads and restores sections
        const state = {
            schema: `${PERSISTED_STATE_SCHEMA}-v4`,
            updatedAt: "2026-09-16T12:00:00.000Z",
            roleAssignments: { copilot: { orchestrator: { priority: "disabled", model: null } } },
            disabledProviders: ["claude"],
            subagents: { total: 10 },
            customSection: { foo: "bar" }
        };
        await writeFile(testFile, JSON.stringify(state), "utf8");

        const restored: Record<string, unknown> = {};
        let isPostRestoreCalled = false;

        const loader = new RouterPersistence({
            stateFile: testFile,
            restoreSection: (section, value) => {
                restored[section] = value;
            },
            onPostRestore: (fullParsed) => {
                assert.equal(fullParsed.schema, `${PERSISTED_STATE_SCHEMA}-v4`);
                isPostRestoreCalled = true;
            }
        });

        assert.equal(loader.load(), true);
        assert.equal(loader.getUpdatedAt(), "2026-09-16T12:00:00.000Z");
        assert.deepEqual(restored.roleAssignments, { copilot: { orchestrator: { priority: "disabled", model: null } } });
        assert.deepEqual(restored.disabledProviders, ["claude"]);
        assert.deepEqual(restored.subagents, { total: 10 });
        assert.deepEqual(restored.customSection, { foo: "bar" });
        assert.equal(isPostRestoreCalled, true);
    } finally {
        try {
            await unlink(testFile);
        } catch {
            /*
      ignore
      */
        }
    }
});

test("RouterPersistence schedulePersist debounces writes", async () => {
    const testFile = join(tmpdir(), `autodev-persistence-sched-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

    try {
        let snapshotCounter = 0;
        const persistence = new RouterPersistence({
            stateFile: testFile,
            debounceMs: 50,
            isMain: true,
            getSnapshot: () => ({ counter: ++snapshotCounter })
        });

        persistence.schedulePersist();
        persistence.schedulePersist(); // coalesced

        // Immediately after scheduling, file should not exist yet
        let isExistsImmediately = false;
        try {
            await stat(testFile);
            isExistsImmediately = true;
        } catch {
            isExistsImmediately = false;
        }
        assert.equal(isExistsImmediately, false);

        // Wait for the debounced write itself instead of assuming the event loop
        // can service the timer within a fixed interval while the full suite runs.
        let fileStat;
        for (let attempt = 0; attempt < 100; attempt += 1) {
            try {
                fileStat = await stat(testFile);
                break;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        }
        assert.ok(fileStat, "debounced persistence did not complete within 1 second");
        assert.ok(fileStat.isFile());
        assert.equal(snapshotCounter, 1);
    } finally {
        try {
            await unlink(testFile);
        } catch {
            /*
      ignore
      */
        }
    }
});

test("restoreProviderTelemetrySection restores telemetry maps and records", () => {
    const currentMap = new Map([["claude", emptyTelemetry()]]);

    restoreProviderTelemetrySection(currentMap, {
        claude: {
            attempts: 5,
            successes: 4,
            failures: 1,
            skipped: 0,
            lastAttemptAt: "2026-09-16T10:00:00.000Z",
            lastSuccessAt: "2026-09-16T10:00:05.000Z",
            lastFailureAt: "2026-09-16T09:59:00.000Z",
            lastFailureClass: "timeout",
            lastFailure: { code: "ETIMEDOUT" },
            lastCheck: {
                at: "2026-09-16T10:01:00.000Z",
                ok: true,
                failureClass: null,
                detail: "probe answered"
            }
        },
        unknownProvider: {
            attempts: 99
        }
    });

    const claudeState = currentMap.get("claude")!;
    assert.equal(claudeState.attempts, 5);
    assert.equal(claudeState.successes, 4);
    assert.equal(claudeState.failures, 1);
    assert.equal(claudeState.lastFailureClass, "timeout");
    assert.deepEqual(claudeState.lastFailure, { code: "ETIMEDOUT" });
    // An operator check survives a restart as health evidence.
    assert.deepEqual(claudeState.lastCheck, {
        at: "2026-09-16T10:01:00.000Z",
        ok: true,
        failureClass: null,
        detail: "probe answered"
    });
    assert.equal(currentMap.has("unknownProvider"), false);
});

test("a persisted operator check keeps the model listing it carried", () => {
    // The check is Core's contract, so the listing it carried is restored with
    // it: an operator reads the verdict and the listing as one piece of
    // evidence, and the listing is what says which models answered.
    const currentMap = new Map([["claude", emptyTelemetry()]]);
    const listing = {
        status: "observed" as const,
        source: "bridge",
        observedAt: "2026-09-16T10:00:59.000Z",
        lastAttemptAt: "2026-09-16T10:00:59.000Z",
        models: []
    };

    restoreProviderTelemetrySection(currentMap, {
        claude: {
            lastCheck: {
                at: "2026-09-16T10:01:00.000Z",
                ok: true,
                failureClass: null,
                detail: "probe answered",
                models: listing
            }
        }
    });

    assert.deepEqual(currentMap.get("claude")?.lastCheck, {
        at: "2026-09-16T10:01:00.000Z",
        ok: true,
        failureClass: null,
        detail: "probe answered",
        models: listing
    });
});

test("an operator check whose listing no longer parses is restored without it", () => {
    // A listing written by an older Runtime may no longer satisfy the current
    // discovery contract. The verdict is the evidence that matters, so the
    // check is restored and the listing is left out, rather than the whole
    // record being refused.
    const currentMap = new Map([["claude", emptyTelemetry()]]);

    restoreProviderTelemetrySection(currentMap, {
        claude: {
            lastCheck: {
                at: "2026-09-16T10:01:00.000Z",
                ok: true,
                failureClass: null,
                detail: "probe answered",
                models: { status: "observed", source: "bridge" }
            }
        }
    });

    assert.deepEqual(currentMap.get("claude")?.lastCheck, {
        at: "2026-09-16T10:01:00.000Z",
        ok: true,
        failureClass: null,
        detail: "probe answered"
    });
});

test("a saved value that is not an operator check is refused", () => {
    const currentMap = new Map([["claude", emptyTelemetry()]]);

    restoreProviderTelemetrySection(currentMap, {
        claude: { lastCheck: { at: "not a timestamp", ok: "yes" } }
    });

    assert.equal(currentMap.get("claude")?.lastCheck, null);
});

test("convenience functions delegate to default persistence manager", async () => {
    const custom = new RouterPersistence({
        getSnapshot: () => ({ defaultTest: true })
    });
    setDefaultPersistenceManager(custom);
    assert.equal(getDefaultPersistenceManager(), custom);

    const serialized = serializeRouterState();
    assert.equal(JSON.parse(serialized).defaultTest, true);

    setDefaultPersistenceManager(null);
});

test("a state write that fails leaves no temporary file, and load removes stale ones", async () => {
    const { mkdtempSync, readdirSync, rmSync, mkdirSync, utimesSync, writeFileSync } = await import("node:fs");
    const directory = mkdtempSync(join(tmpdir(), "autodev-router-state-"));
    try {
        // The rename fails: the state file's path is a directory.
        const blocked = join(directory, "blocked.json");
        mkdirSync(blocked);
        const failing = new RouterPersistence({
            stateFile: blocked,
            getSnapshot: () => ({ control: true })
        });
        assert.equal(await failing.persistNow(), false);
        assert.deepEqual(
            readdirSync(directory).filter((name) => name !== "blocked.json"),
            []
        );

        // Left behind by a killed write long ago, and by a write in progress.
        const state = join(directory, "state.json");
        const stale = "state.json.123456789";
        const fresh = "state.json.987654321";
        writeFileSync(join(directory, stale), "{}");
        writeFileSync(join(directory, fresh), "{}");
        const longAgo = new Date(Date.now() - 60 * 60_000);
        utimesSync(join(directory, stale), longAgo, longAgo);
        new RouterPersistence({ stateFile: state }).load();
        const left = readdirSync(directory);
        assert.equal(left.includes(stale), false);
        assert.equal(left.includes(fresh), true, "a live write may be mid-write");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
