/**
The observation signals the Usage surface reads, and the availability the
Runtime declares for each of them.

An observation signal is a fact the Runtime can observe about the work it
routes: a logical request, a provider attempt, an agent launch, a commit, a
skill read, a context compaction, a provider hop, a provider latency, a
served model.

Some signals are structural. A context compaction happens inside the agent
that owns the context, and no provider reports the model it served, so the
Runtime never sees either one. A Usage panel that counts such a signal
cannot answer with a number, and the zero it would report is a fabrication:
it says "none happened" where the truth is "nobody looked".

The Runtime therefore declares, per signal, whether it publishes that signal
and why not when it does not. The declaration is the authority: a panel
whose signal is not published reports the signal as not observed, never as
a measured zero. A signal the Runtime does not declare at all is not
governed by this contract -- it belongs to another producer, and its panels
keep the availability that producer's own evidence gives them.
*/

import { z } from "zod";

/**
The observation signals the Runtime's own telemetry can publish.

The list is closed on purpose: an unlisted signal is one this Runtime does
not own, and treating it as unpublished would silently hide evidence another
producer publishes.
*/
export const OBSERVATION_SIGNAL_IDS = [
    "logical-request",
    "provider-attempt",
    "agent-launch",
    "git-commit",
    "skill-event",
    "context-compaction",
    "provider-hop",
    "provider-latency",
    "served-model"
] as const;

export type ObservationSignalId = (typeof OBSERVATION_SIGNAL_IDS)[number];

/**
Whether the Runtime publishes a signal, and why not when it does not.
*/
const OBSERVATION_SIGNAL_AVAILABILITIES = ["published", "not-published"] as const;

export const observationSignalAvailabilitySchema = z
    .strictObject({
        id: z.enum(OBSERVATION_SIGNAL_IDS),
        availability: z.enum(OBSERVATION_SIGNAL_AVAILABILITIES),
        reason: z.string().nullable()
    })
    .readonly();

/**
The Runtime's declared availability for every signal it owns.
*/
export const observationSignalInventorySchema = z
    .strictObject({
        signals: z.array(observationSignalAvailabilitySchema).readonly()
    })
    .readonly();

export type ObservationSignalAvailability = z.infer<typeof observationSignalAvailabilitySchema>;
export type ObservationSignalInventory = z.infer<typeof observationSignalInventorySchema>;

/**
The inventory the Runtime publishes: what its telemetry observes, and what it
cannot.

This is the architecture's own statement, so the Runtime publishes it rather
than each consumer guessing. A signal is listed as unpublished when the
Runtime's execution path never produces it -- not when it happened not to
happen in a window.
*/
const PUBLISHED = "published" as const;
const NOT_PUBLISHED = "not-published" as const;

export const RUNTIME_OBSERVATION_SIGNAL_INVENTORY: ObservationSignalInventory = {
    signals: [
        { id: "logical-request", availability: PUBLISHED, reason: null },
        { id: "provider-attempt", availability: PUBLISHED, reason: null },
        { id: "agent-launch", availability: PUBLISHED, reason: null },
        { id: "git-commit", availability: PUBLISHED, reason: null },
        { id: "skill-event", availability: PUBLISHED, reason: null },
        {
            id: "context-compaction",
            availability: NOT_PUBLISHED,
            reason: "A context compaction happens inside the agent that owns the context, and an ACP session manages its own context window. AutoDev routes the turn, not the agent's context, so no compaction crosses the Runtime's boundary."
        },
        {
            id: "provider-hop",
            availability: NOT_PUBLISHED,
            reason: "A session is pinned to one provider for its whole life, so the provider serving a role never changes mid-session. The hop that the retired Responses bridge observed no longer exists."
        },
        {
            id: "served-model",
            availability: NOT_PUBLISHED,
            reason: "No provider reports the model it served for an attempt. The Runtime publishes the model it requested, and the served model stays unobserved rather than being inferred from the request."
        }
    ]
};

/**
The signals the Runtime declares as unpublished, with the reason each one is
unobservable.

A signal the inventory does not mention is not in this map: it is either
published or owned by another producer, and neither is a reason to hide a
panel.
*/
export function unobservedObservationSignals(
    inventory: ObservationSignalInventory | null | undefined
): ReadonlyMap<ObservationSignalId, string> {
    const unobserved = new Map<ObservationSignalId, string>();
    const declared = inventory?.signals ?? [];
    for (const signal of declared) {
        if (signal.availability !== "not-published") continue;
        unobserved.set(signal.id, signal.reason ?? "The Runtime does not publish this observation signal.");
    }
    return unobserved;
}
