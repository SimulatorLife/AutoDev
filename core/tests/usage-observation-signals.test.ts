import assert from "node:assert/strict";
import test from "node:test";

import { compareStrings } from "../src/shared/sorting.ts";
import {
    OBSERVATION_SIGNAL_IDS,
    observationSignalInventorySchema,
    RUNTIME_OBSERVATION_SIGNAL_INVENTORY,
    unobservedObservationSignals
} from "../src/usage/observation-signals.ts";

/**
The declaration is the Runtime's own statement of what it observes. A signal
the Runtime owns but never declares is a hole in that statement: a consumer
that asks about it is told the Runtime said nothing, which reads as "nobody
looked" about a signal the Runtime does publish.
*/
test("the Runtime declares every observation signal it owns, exactly once", () => {
    const declared = RUNTIME_OBSERVATION_SIGNAL_INVENTORY.signals.map((signal) => signal.id);
    assert.deepEqual([...declared].sort(compareStrings), [...OBSERVATION_SIGNAL_IDS].sort(compareStrings));
    assert.equal(new Set(declared).size, declared.length, "a signal is declared twice");
});

test("the declaration names no signal outside the closed list", () => {
    const known = new Set<string>(OBSERVATION_SIGNAL_IDS);
    for (const signal of RUNTIME_OBSERVATION_SIGNAL_INVENTORY.signals) {
        assert.ok(known.has(signal.id), `${signal.id} is not one of the Runtime's signals`);
    }
});

test("a signal the Runtime cannot observe says why, and one it can does not pretend to", () => {
    for (const signal of RUNTIME_OBSERVATION_SIGNAL_INVENTORY.signals) {
        if (signal.availability === "not-published") {
            assert.ok(signal.reason && signal.reason.length > 0, `${signal.id} is unobservable without a reason`);
        } else {
            assert.equal(signal.reason, null, `${signal.id} is published and carries no reason`);
        }
    }
});

test("the published inventory satisfies the projection schema", () => {
    const parsed = observationSignalInventorySchema.safeParse(RUNTIME_OBSERVATION_SIGNAL_INVENTORY);
    assert.equal(parsed.success, true);
});

test("only the signals the Runtime cannot observe read as unobserved", () => {
    const unobserved = unobservedObservationSignals(RUNTIME_OBSERVATION_SIGNAL_INVENTORY);
    assert.deepEqual(Array.from(unobserved.keys()).sort(compareStrings), ["provider-hop"]);
    assert.ok((unobserved.get("provider-hop") ?? "").length > 0);
});
