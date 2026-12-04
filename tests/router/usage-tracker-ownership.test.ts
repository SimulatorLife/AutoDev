import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { MAX_UNKNOWN_WORKSPACE_IDS, UsageTracker } from "@simulatorlife/autodev-runtime/router/usage";

const STRING_COLLATOR = new Intl.Collator("en");

/**
`UsageTracker`'s attribution diagnostics belong to `UsageTracker`.

The counters are a state machine: one observation increments `total`, then
exactly one of `attributed`/`unattributed`, and an observation that was not
attributed also increments exactly one `byReason` entry. Two router modules
were performing that transition by hand -- four levels down into
`usageTracker.attributionDiagnostics.total` and `.byReason.<key>` -- while
the tracker already exposed it as `recordAttributionDiagnostic`.

The result was two sources of truth for one invariant, in the one place a
partial re-implementation is invisible until a counter disagrees: a caller
that forgot the `total += 1`, or added an id to `byReason` under `attributed`,
would produce a status the router never rejected. These tests pin the
ownership so the counters are only reachable through the owner.
*/

const routerRoot = path.join(import.meta.dirname, "..", "..", "runtime", "src", "router");

/**
Walk the router tree so a module added after this test is policed too.
*/
function routerModules(directory: string): string[] {
    const found: string[] = [];
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...routerModules(child));
        else if (entry.name.endsWith(".ts")) found.push(child);
    }
    return found.sort(STRING_COLLATOR.compare);
}

test("the usage module publishes one path into the tracker", () => {
    // The owner and the two accessors that reach it are the whole surface. The
    // module used to publish the tracker's state as five module-level constants
    // captured from the tracker at load time, plus a free function for each of
    // twelve of the owner's methods.
    //
    // The constants were the sharper half: they held the *first* tracker's state
    // objects, so they would have kept serving the original tracker if the
    // default were ever replaced, while every forwarding function followed the
    // replacement -- two homes for one tracker's state, with the router clearing
    // `inFlightUsage` through the captured constant while it read everything
    // else through the forwarding functions.
    //
    // The rule is therefore that nothing in the module may reach *through* the
    // default tracker. The declaration and the two accessors name the variable
    // itself; every alias and every captured state object names one of its
    // properties, so a member access is exactly the shape being forbidden. This
    // fails on both halves at once, and it fails on the alias being reintroduced
    // by a later change that finds one convenient.
    const source = readFileSync(path.join(routerRoot, "usage.ts"), "utf8");
    assert.equal(
        source.includes("defaultUsageTracker."),
        false,
        "only getDefaultUsageTracker and setDefaultUsageTracker may reach the default " +
            "usage tracker; a module-level alias or a captured state object is a " +
            "second path to the tracker"
    );
});

test("a router module owns attribution diagnostics and is the only one that names them", () => {
    // Derived rather than hand-listed: the owner is whichever module declares the
    // field, so moving the state does not require editing this test, and a second
    // declaration anywhere fails instead of silently shadowing.
    const modules = routerModules(routerRoot);
    assert.ok(modules.length > 10, "the router module tree is what this rule governs, not a fixed list");

    const doesDeclare = (file: string): boolean => /^\s*readonly attributionDiagnostics\s*:/mu.test(readFileSync(file, "utf8"));
    const owners = modules.filter(doesDeclare);
    assert.equal(
        owners.length,
        1,
        `exactly one module declares the diagnostics field, found: ${owners.map((file) => path.relative(routerRoot, file)).join(", ")}`
    );

    const owner = owners[0]!;
    const reachers = modules.filter((file) => file !== owner && /\.attributionDiagnostics\b/u.test(readFileSync(file, "utf8")));
    assert.deepEqual(
        reachers.map((file) => path.relative(routerRoot, file)),
        [],
        "no module may read or mutate another object's diagnostics directly; call UsageTracker's recordAttributionDiagnostic instead"
    );
});

test("the diagnostics state machine increments total exactly once per observation", () => {
    const tracker = new UsageTracker();

    tracker.recordAttributionDiagnostic({ attributed: true });
    tracker.recordAttributionDiagnostic({ attributed: true });
    tracker.recordAttributionDiagnostic({
        attributed: false,
        reason: "missing_workspace"
    });
    tracker.recordAttributionDiagnostic({
        attributed: false,
        reason: "unknown_workspace_id",
        unknownWorkspaceId: "ws-unknown"
    });

    const status = tracker.attributionDiagnosticsStatus();
    assert.equal(status.total, 4);
    assert.equal(status.attributed, 2);
    assert.equal(status.unattributed, 2);
    assert.equal(status.byReason.missing_workspace, 1);
    assert.equal(status.byReason.unknown_workspace_id, 1);
    // Every observation that was not attributed is accounted for by exactly one
    // reason, so the reasons account for the unattributed count. A reason that
    // did not explain an observation would leave the operator reading two
    // different totals from one block.
    assert.equal(status.byReason.missing_workspace + status.byReason.unknown_workspace_id, status.unattributed);
});

test("the remembered-id ring stays bounded and drops the oldest first", () => {
    const tracker = new UsageTracker();
    const unknownId = (id: string): void => {
        tracker.recordAttributionDiagnostic({
            attributed: false,
            reason: "unknown_workspace_id",
            unknownWorkspaceId: id
        });
    };

    unknownId("oldest");
    for (let index = 0; index < MAX_UNKNOWN_WORKSPACE_IDS; index++) unknownId(`ws-${index}`);

    const ids = tracker.attributionDiagnosticsStatus().unknownWorkspaceIds;
    assert.equal(ids.length, MAX_UNKNOWN_WORKSPACE_IDS);
    assert.equal(ids.includes("oldest"), false);
    assert.equal(ids.at(-1), `ws-${MAX_UNKNOWN_WORKSPACE_IDS - 1}`, "the newest id must survive");
});
