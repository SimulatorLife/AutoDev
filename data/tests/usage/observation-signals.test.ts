/**
The Runtime's declaration of what it observes decides whether a Usage panel
may answer with a number.

A count panel reads the same aggregate either way: the count query answers
with a zero row whether the event never happened or the producer never
published the signal at all. The declaration is what separates "none
happened" from "nobody looked", so a signal the Runtime does not publish is
reported as not observed -- never as a measured zero.
*/

import assert from "node:assert/strict";
import test from "node:test";

import type { ObservationSignalInventory, UsageFilterSelection } from "@simulatorlife/autodev-core";

import { OpenLITUsageClient, USAGE_WIDGET_IDS } from "../../src/usage/openlit-usage-client.ts";

const selection: UsageFilterSelection = {
    range: "24H",
    values: {}
};

function makeWidget(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        key,
        querySucceeded: true,
        observed: false,
        partial: false,
        rows: [],
        ...overrides
    };
}

/**
A payload whose compaction and hop panels report an observed zero: the
aggregate the Usage service answers with when the producer published
nothing.
*/
function zeroPayload(): Record<string, unknown> {
    const observed: Record<string, Record<string, unknown> | undefined> = {
        "logical-requests": { rows: [{ requests: "12" }], valuePath: "0.requests" },
        "context-compactions": { rows: [{ compactions: "0" }], valuePath: "0.compactions" },
        "provider-hops": { rows: [{ hops: "0" }], valuePath: "0.hops" }
    };
    return {
        schema: "autodev-openlit-usage-v5",
        widgets: USAGE_WIDGET_IDS.map((id) => makeWidget(id, { observed: true, ...observed[id] })),
        filterOptions: {
            workspace: { supported: true, values: ["repo-a"] },
            provider: { supported: true, values: ["openai"] },
            model: { supported: true, values: [] },
            agent: { supported: true, values: ["worker"] },
            skill: { supported: true, values: [] }
        },
        traceList: { kind: "not-applicable", reason: "skill-filter" }
    };
}

async function readSnapshot(
    payload: Record<string, unknown>,
    observationSignals: ObservationSignalInventory | null
): Promise<Awaited<ReturnType<OpenLITUsageClient["query"]>>> {
    const client = new OpenLITUsageClient({
        baseUrl: "http://127.0.0.1:3000",
        serviceToken: "usage-token",
        fetchImpl: async () => Response.json(payload, { headers: { "Content-Type": "application/json" } })
    });
    return client.query(selection, { observationSignals });
}

test("a signal the Runtime does not publish is not observed, never a measured zero", async () => {
    const result = await readSnapshot(zeroPayload(), {
        signals: [
            {
                id: "context-compaction",
                availability: "not-published",
                reason: "A compaction happens inside the agent that owns the context."
            },
            {
                id: "provider-hop",
                availability: "not-published",
                reason: "A session is pinned to one provider for its whole life."
            }
        ]
    });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;

    // The source answered with a zero for both panels. Neither may be
    // reported as a count: the Runtime publishes neither signal.
    assert.equal(result.data.metrics.contextCompactions, null);
    assert.equal(result.data.metrics.contextCompactionRatePercent, null);
    assert.equal(result.data.metrics.contextCompactionsOverTime, null);
    assert.equal(result.data.metrics.contextCompactionsByWorkspace, null);
    assert.equal(result.data.metrics.providerHops, null);
    assert.equal(result.data.metrics.providerHopRatePercent, null);
    assert.equal(result.data.metrics.providerHopsOverTime, null);

    // The reason is part of the evidence: "not observed" alone does not say
    // whether a signal is unsupported, absent, or failed to be collected.
    assert.deepEqual(result.data.metrics.unobservedSignals, [
        { signal: "context-compaction", reason: "A compaction happens inside the agent that owns the context." },
        { signal: "provider-hop", reason: "A session is pinned to one provider for its whole life." },
        { signal: "served-model", reason: "The Runtime did not declare that it publishes this observation signal." }
    ]);
});

test("a Runtime that declares nothing leaves the affected signals uncounted", async () => {
    const result = await readSnapshot(zeroPayload(), null);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;

    assert.equal(result.data.metrics.contextCompactions, null);
    assert.equal(result.data.metrics.providerHops, null);
    assert.deepEqual(
        result.data.metrics.unobservedSignals.map((entry) => entry.signal),
        ["context-compaction", "provider-hop", "served-model"]
    );
});

test("a declared signal answers with its count, and a zero in the window is a real zero", async () => {
    const result = await readSnapshot(zeroPayload(), {
        signals: [
            { id: "context-compaction", availability: "published", reason: null },
            { id: "provider-hop", availability: "published", reason: null }
        ]
    });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;

    assert.equal(result.data.metrics.contextCompactions, 0);
    assert.equal(result.data.metrics.providerHops, 0);
    // The served model was neither declared nor observed in this window.
    assert.deepEqual(
        result.data.metrics.unobservedSignals.map((entry) => entry.signal),
        ["served-model"]
    );
});

test("an observed event in the window is evidence that the signal is published", async () => {
    const payload = zeroPayload();
    const widgets = payload.widgets as Record<string, unknown>[];
    const compaction = widgets.find((widget) => widget.key === "context-compactions");
    assert.ok(compaction);
    compaction.rows = [{ compactions: "2" }];

    const result = await readSnapshot(payload, null);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;

    // The window contains compactions, so the signal was published even
    // though no Runtime declared it.
    assert.equal(result.data.metrics.contextCompactions, 2);
    assert.deepEqual(
        result.data.metrics.unobservedSignals.map((entry) => entry.signal),
        ["provider-hop", "served-model"]
    );
});
