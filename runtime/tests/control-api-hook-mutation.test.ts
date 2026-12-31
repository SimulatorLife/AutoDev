import assert from "node:assert/strict";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { CONTROL_API_HOOKS_APPLIED_OPERATION_NAME, CONTROL_API_HOOKS_OPERATION_NAME } from "@simulatorlife/autodev-core";
import { CODEX_HOST_ARGUMENT } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";

import { hooksAppliedView, readHooksCatalog } from "../src/control-api/hooks-applied.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { makeRequest, responseRecorder, withControlApiCredential } from "./support/control-api-harness.ts";
import { sha256 } from "./support/hash.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

const SERVICE_TOKEN = "h".repeat(64);
const OPERATOR_ACTOR = "hook-mutation-operator";
const VIEWER_ACTOR = "hook-mutation-viewer";

/**
The canonical declaration the write starts from.

It declares one event for every target and one event for Codex alone, so a
write that lands in the wrong place is visible: an event the target
inherits and an event the target declares are written to different parts of
the document, and the write says which one it chose.
*/
const DECLARATION = `{
  // The shared declaration.
  "hooks": {
    "sessionStart": [
      {
        "type": "command",
        "matcher": ".*",
        "command": "node session-start.ts"
      }
    ]
  },
  "codexcli": {
    "hooks": {
      "sessionEnd": [
        {
          "type": "command",
          "command": "node session-end.ts"
        }
      ]
    }
  }
}`;

/**
Isolated repository and applied-state directories. No generation is required.
*/
function fixture(t: TestContext): {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly root: string;
} {
    const root = temporaryDirectory(t, "autodev-hook-mutation-");
    const repositoryRoot = path.join(root, "repo");
    const codexHome = path.join(root, "codex");
    mkdirSync(path.join(repositoryRoot, ".rulesync"), { recursive: true });
    writeFileSync(path.join(repositoryRoot, ".rulesync", "hooks.jsonc"), DECLARATION, "utf8");
    mkdirSync(codexHome);
    return { repositoryRoot, codexHome, root };
}

test("the hook declaration publishes the target's effective events and observed revision", async (t) => {
    const options = fixture(t);
    t.after(() => rmSync(options.root, { recursive: true, force: true }));
    const result = readHooksCatalog(options.repositoryRoot);
    assert.equal(result.schema, "autodev-control-hooks-v2");
    assert.equal(result.target, "codexcli");
    assert.equal(result.readOnly, true);
    assert.match(String(result.revision), /^[a-f0-9]{64}$/u);
    const events = result.events;
    assert.deepEqual(
        events.map((event) => event.event),
        ["sessionStart", "sessionEnd"]
    );
    // The event every target inherits and the event Codex alone declares are
    // told apart, because that is what decides who else an edit reaches.
    assert.equal(events[0]?.origin, "shared");
    assert.equal(events[1]?.origin, "target");
    assert.equal(events[0]?.actions[0]?.command, "node session-start.ts");
});

test("the hook declaration publishes the canonical source beside the events", async (t) => {
    const options = fixture(t);
    t.after(() => rmSync(options.root, { recursive: true, force: true }));
    const result = readHooksCatalog(options.repositoryRoot);
    // The source is published as the repository holds it, comments included: a
    // raw view that lost them would be a serialization of the declaration
    // rather than its source.
    assert.equal(result.sourceText, DECLARATION);
    // The revision names the bytes the source text and the events came from,
    // so the two views of the declaration cannot describe different
    // declarations.
    assert.equal(result.revision, sha256(DECLARATION));
});

test("external hook changes update the declared side without generating a projection", async (t) => {
    const options = fixture(t);
    t.after(() => rmSync(options.root, { recursive: true, force: true }));
    const before = readHooksCatalog(options.repositoryRoot);
    const changed = DECLARATION.replace("node session-start.ts", "node changed.ts");
    writeFileSync(path.join(options.repositoryRoot, ".rulesync", "hooks.jsonc"), changed);
    const after = readHooksCatalog(options.repositoryRoot);
    assert.notEqual(after.revision, before.revision);
    assert.equal(after.events[0]?.actions[0]?.command, "node changed.ts");
    const applied = hooksAppliedView(options.repositoryRoot, options.codexHome);
    assert.equal(applied.available, false);
    assert.deepEqual(applied.events, []);
});

test("an applied projection written by the installer reads as converged with its apply time", async (t) => {
    const options = fixture(t);
    t.after(() => rmSync(options.root, { recursive: true, force: true }));
    // The installer projects each declared command with the Codex host
    // argument appended; the reconciliation compares the declaration in that
    // projected form, so an up-to-date projection is not drift.
    const appliedPath = path.join(options.codexHome, "hooks.json");
    writeFileSync(
        appliedPath,
        JSON.stringify({
            hooks: {
                SessionStart: [{ matcher: ".*", hooks: [{ type: "command", command: `node session-start.ts ${CODEX_HOST_ARGUMENT}` }] }],
                SessionEnd: [{ hooks: [{ type: "command", command: `node session-end.ts ${CODEX_HOST_ARGUMENT}` }] }]
            }
        })
    );
    const applied = hooksAppliedView(options.repositoryRoot, options.codexHome);
    const status = applied.reconciliation.status as Record<string, unknown>;
    assert.equal(status.desiredGeneration, status.observedGeneration);
    assert.equal(status.convergence, "converged");
    // Each event also reads as the same on its own, not only the whole.
    assert.deepEqual(
        applied.declaredEvents.map(({ event, actions }) => ({ event, actions })),
        applied.events
    );
    // The projection's write is the last apply; the read is the observation.
    assert.equal(status.lastApplyAt, statSync(appliedPath).mtime.toISOString());
    assert.equal(typeof status.lastObservationAt, "string");
});

test("canonical hook operation reads still require authentication", async (t) => {
    const options = fixture(t);
    t.after(() => rmSync(options.root, { recursive: true, force: true }));
    await withControlApiCredential({ token: SERVICE_TOKEN, operators: OPERATOR_ACTOR, viewers: VIEWER_ACTOR }, async () => {
        for (const [method, resource] of [
            ["GET", `/control/operations/${CONTROL_API_HOOKS_OPERATION_NAME}`],
            ["GET", `/control/operations/${CONTROL_API_HOOKS_APPLIED_OPERATION_NAME}`],
            ["PATCH", `/control/operations/${CONTROL_API_HOOKS_OPERATION_NAME}`]
        ] as const) {
            const response = responseRecorder();
            await didHandleControlApiRequest(makeRequest(method, resource), response, resource, options);
            assert.equal(response.statusCode, 401);
        }
    });
});

test("the applied hook reader publishes the projection beside the declared side", async (t) => {
    const options = fixture(t);
    const result = hooksAppliedView(options.repositoryRoot, options.codexHome);
    assert.equal(result.schema, "autodev-control-hooks-applied-v1");
    assert.equal(result.target, "codexcli");
    assert.equal(result.available, false);
    // Nothing has been applied yet, so the declared side is published and the
    // observed side is empty rather than a claim that they agree.
    assert.deepEqual(result.events, []);
    const declared = result.declaredEvents as readonly { event: string }[];
    assert.deepEqual(
        declared.map((event) => event.event),
        ["sessionStart", "sessionEnd"]
    );
});
