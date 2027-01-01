import { z } from "zod";

import {
    type CooldownEntry,
    type CooldownSyncDelta,
    type CooldownSyncMapDelta,
    type CooldownSyncSnapshot,
    isRepresentableCooldownDeadline,
    retainCooldownDeadline
} from "./index.ts";

const scopeKey = z.string().min(1);
const cooldownEntry = z.strictObject({
    until: z.number().refine(isRepresentableCooldownDeadline),
    kind: z.enum(["config", "probe", "hard", "transient"]),
    failureClass: z.string().nullable(),
    resetsAt: z.string().nullable(),
    since: z.number().finite(),
    model: z.string().optional(),
    detail: z.string().nullable().optional()
});
const streak = z.number().int().nonnegative();

function mapDelta<T extends z.ZodType>(value: T) {
    return z
        .strictObject({ upsert: z.record(scopeKey, value), remove: z.array(scopeKey) })
        .refine(({ upsert, remove }) => new Set(remove).size === remove.length && remove.every((key) => !Object.hasOwn(upsert, key)));
}

function isProviderScope(key: string): boolean {
    return !key.includes("\0");
}

/**
One exact model of a provider, as `provider\0model`.
*/
function isModelScope(key: string): boolean {
    const separator = key.indexOf("\0");
    return separator > 0 && separator < key.length - 1 && !key.includes("\0", separator + 1);
}

function scopesOf({ upsert, remove }: CooldownSyncMapDelta<unknown>): string[] {
    return [...Object.keys(upsert), ...remove];
}

const cooldownTracks = z.strictObject({
    cooldowns: z.record(scopeKey, cooldownEntry),
    modelCooldowns: z.record(scopeKey, cooldownEntry),
    probeCooldowns: z.record(scopeKey, cooldownEntry),
    failureStreaks: z.record(scopeKey, streak),
    probeStreaks: z.record(scopeKey, streak)
});

function isFailureScope(key: string): boolean {
    return isProviderScope(key) || isModelScope(key);
}

function hasValidCooldownTracks(tracks: z.infer<typeof cooldownTracks>): boolean {
    return (
        [tracks.cooldowns, tracks.probeCooldowns, tracks.probeStreaks].every((track) => Object.keys(track).every(isProviderScope)) &&
        Object.keys(tracks.modelCooldowns).every(isModelScope) &&
        Object.keys(tracks.failureStreaks).every(isFailureScope) &&
        Object.entries(tracks.modelCooldowns).every(([key, entry]) => entry.kind === "config" && entry.model === key.slice(key.indexOf("\0") + 1)) &&
        Object.values(tracks.cooldowns).every((entry) => entry.kind !== "probe") &&
        Object.values(tracks.probeCooldowns).every((entry) => entry.kind === "probe")
    );
}

const snapshotSchema = cooldownTracks.refine(hasValidCooldownTracks);

/**
A complete authoritative snapshot must be valid before a worker replaces its previous view.
*/
export function isCooldownSyncSnapshot(value: unknown): value is CooldownSyncSnapshot {
    return snapshotSchema.safeParse(value).success;
}

const deltaSchema = z
    .strictObject({
        cooldowns: mapDelta(cooldownEntry),
        modelCooldowns: mapDelta(cooldownEntry),
        probeCooldowns: mapDelta(cooldownEntry),
        failureStreaks: mapDelta(streak),
        probeStreaks: mapDelta(streak)
    })
    .refine(
        (delta) =>
            [delta.cooldowns, delta.probeCooldowns, delta.probeStreaks].every((track) => track.remove.every(isProviderScope)) &&
            delta.modelCooldowns.remove.every(isModelScope) &&
            delta.failureStreaks.remove.every(isFailureScope) &&
            hasValidCooldownTracks({
                cooldowns: delta.cooldowns.upsert,
                modelCooldowns: delta.modelCooldowns.upsert,
                probeCooldowns: delta.probeCooldowns.upsert,
                failureStreaks: delta.failureStreaks.upsert,
                probeStreaks: delta.probeStreaks.upsert
            })
    );

const observedScopeRevisions = z.record(scopeKey, z.number().int().positive().nullable());
const requestSchema = z.strictObject({
    epoch: z.uuid(),
    observedScopeRevisions,
    delta: deltaSchema
});

const observationSchema = z.strictObject({ epoch: z.uuid(), revisions: z.record(scopeKey, z.number().int().positive()) });
export type CooldownRevisionObservation = Readonly<z.infer<typeof observationSchema>>;

export function isCooldownRevisionObservation(value: unknown): value is CooldownRevisionObservation {
    return observationSchema.safeParse(value).success;
}

function touchedScopes(delta: CooldownSyncDelta): Set<string> {
    return new Set(Object.values(delta).flatMap(scopesOf));
}

export function createCooldownDeltaRequest(observation: CooldownRevisionObservation, delta: CooldownSyncDelta) {
    return {
        epoch: observation.epoch,
        observedScopeRevisions: Object.fromEntries(
            Array.from(touchedScopes(delta), (key) => [key, Object.hasOwn(observation.revisions, key) ? observation.revisions[key]! : null])
        ),
        delta
    };
}

function mergeMap<T>(
    current: Record<string, T>,
    delta: CooldownSyncMapDelta<T>,
    canRemove: (key: string, value: T) => boolean,
    upsert: (old: T | undefined, value: T) => T
): Record<string, T> {
    const next = new Map(Object.entries(current));
    for (const key of delta.remove) {
        const value = next.get(key);
        if (value !== undefined && canRemove(key, value)) next.delete(key);
    }
    for (const [key, value] of Object.entries(delta.upsert)) next.set(key, upsert(next.get(key), value));
    return Object.fromEntries(next);
}

function retainStreak(current: number | undefined, observation: number): number {
    return Math.max(current ?? 0, observation);
}

function mergeCooldownMaps(
    current: CooldownSyncSnapshot,
    delta: CooldownSyncDelta,
    canRemoveHold: (key: string, value: CooldownEntry, isProbe: boolean) => boolean,
    canRemoveProbe: (key: string) => boolean
): CooldownSyncSnapshot {
    return {
        cooldowns: mergeMap(current.cooldowns, delta.cooldowns, (key, value) => canRemoveHold(key, value, false), retainCooldownDeadline),
        modelCooldowns: mergeMap(
            current.modelCooldowns,
            delta.modelCooldowns,
            (key, value) => canRemoveHold(key, value, false),
            retainCooldownDeadline
        ),
        probeCooldowns: mergeMap(
            current.probeCooldowns,
            delta.probeCooldowns,
            (key, value) => canRemoveHold(key, value, true),
            retainCooldownDeadline
        ),
        // The authoritative admitted-success and explicit reset operations own failure-streak removal.
        failureStreaks: mergeMap(current.failureStreaks, delta.failureStreaks, () => false, retainStreak),
        probeStreaks: mergeMap(current.probeStreaks, delta.probeStreaks, canRemoveProbe, retainStreak)
    };
}

/**
Pending failure evidence is safe to overlay; unacknowledged removals are not.
*/
export function overlayCooldownUpserts(current: CooldownSyncSnapshot, delta: CooldownSyncDelta): CooldownSyncSnapshot {
    return mergeCooldownMaps(
        current,
        delta,
        () => false,
        () => false
    );
}

/**
Exact scope compare-and-set for removals; observed failures can only strengthen the current hold.
*/
export function mergeObservedCooldownDelta(
    current: CooldownSyncSnapshot,
    observation: CooldownRevisionObservation,
    input: unknown,
    isActiveGeneration: boolean,
    now = Date.now()
): { snapshot: CooldownSyncSnapshot; observedFailureScopes: string[] } {
    const parsed = requestSchema.parse(input);
    if (parsed.epoch !== observation.epoch) throw new Error("Cooldown observation belongs to a replaced Router authority.");
    // JSON transport cannot carry explicit undefined optional fields.
    const delta = parsed.delta as CooldownSyncDelta;
    const scopes = touchedScopes(delta);
    if (
        Object.keys(parsed.observedScopeRevisions).length !== scopes.size ||
        [...scopes].some((key) => !Object.hasOwn(parsed.observedScopeRevisions, key))
    ) {
        throw new Error("Cooldown mutation lacks exact observed scope revisions.");
    }
    const canRemove = (key: string): boolean =>
        isActiveGeneration && parsed.observedScopeRevisions[key] === (Object.hasOwn(observation.revisions, key) ? observation.revisions[key] : null);
    const observedFailureScopes = [...new Set(Object.values(delta).flatMap(({ upsert }) => Object.keys(upsert)))];
    return {
        snapshot: mergeCooldownMaps(current, delta, (key, value, isProbe) => canRemove(key) && (value.until <= now || isProbe), canRemove),
        observedFailureScopes
    };
}
