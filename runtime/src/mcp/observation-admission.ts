/**
The host-wide bound on concurrent input observations.

Every observer process keeps a private lane budget, so one observer cannot
saturate itself. Several observers serve one host -- the gateway starts one
backend process per workspace and role -- so the host needs a bound of its
own: an observation that cannot be admitted is refused with a capacity
failure, and the command still runs without a freshness proof.

The shared state is a directory of slots: one file per admitted
observation, holding the process that owns it. A slot whose owner is gone,
or that outlived any observation, is stale and is reaped. The count and the
admission itself happen under one exclusive lock, so two processes cannot
both take the last slot.

The shared state is also a security boundary. It holds the lock every
admission takes, so it must be a real directory that belongs to this
account: a directory reached through a link, or one another account owns,
is refused. A refusal is loud -- the host cannot enforce its bound, so it
does not observe -- rather than a silent degradation to a per-process
budget alone.
*/
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    statSync,
    unlinkSync,
    writeSync
} from "node:fs";
import path from "node:path";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { flockSync } from "fs-ext";

import { autodevRunDirectory } from "../shared/autodev-home.ts";

const ADMISSION_DIRECTORY = "observation-admission";
const LOCK_FILE = "admission.lock";
const SLOT_PREFIX = "slot-";
/**
No observation may outlive this: the longest observation deadline bounds it.
A slot older than this belongs to a process that died mid-observation.
*/
const MAX_SLOT_AGE_MS = 10 * 60_000;
/**
How often a contended admission lock is retried before the observation is
refused.
*/
const ADMISSION_LOCK_ATTEMPTS = 20;
/**
Refuse to follow a link when the platform can say so. Windows has no such
flag, so the shared state is protected there by the ownership and mode
checks alone.
*/
const NO_FOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

/**
The host-wide goal slots. A goal observation may use a standard slot when
no goal slot is free.
*/
const DEFAULT_GOAL_SLOTS = 4;
/**
The host-wide standard slots.
*/
const DEFAULT_COMMAND_SLOTS = 8;

export type ObservationSlotKind = "goal" | "command";

export interface HostObservationAdmissionOptions {
    /**
    The host-wide goal slots.
    */
    readonly goalSlots?: number;
    /**
    The host-wide standard slots. A goal observation may use a standard slot
    when no goal slot is free, exactly as one observer may.
    */
    readonly commandSlots?: number;
    /**
    The shared state directory. It defaults to the Runtime's own run
    directory, which every backend process of one host shares.
    */
    readonly directory?: string;
    readonly now?: () => number;
}

/**
Why an observation was not admitted.
*/
export type HostObservationRefusal = "host_capacity" | "shared_state_unavailable";

/**
The outcome of one admission.

A refused admission is not an error: the host is at its bound, or its
shared state cannot hold the bound, and the observation does not start.
*/
export type HostObservationAdmission =
    | {
          readonly admitted: true;
          /**
          The shared state that enforced the host's bound.
          */
          readonly directory: string;
          readonly release: () => void;
      }
    | {
          readonly admitted: false;
          readonly reason: HostObservationRefusal;
          /**
          The shared state that could not be used, or null when there is none
          to hold the bound in.
          */
          readonly directory: string | null;
      };

/**
Whether a directory belongs to this account alone. The shared state holds
the lock every admission takes, so another account must not be able to
write it.
*/
function isPrivateDirectory(directory: string): boolean {
    const stat = statSync(directory);
    return stat.isDirectory() && !hasModeBits(stat.mode, 0o077, process.platform) && (!process.getuid || stat.uid === process.getuid());
}

/**
The shared state directory, when it can hold the shared state safely.

The directory that holds the lock and the slots is the boundary, and it is
a precise one: it must be a real directory -- not a link someone else
planted -- and it must belong to this account alone, so that nobody else can
forge a slot or remove one. The path is resolved physically, so a run
directory reached through a link still yields one shared state for the whole
host instead of one per spelling of the path.

The revision cache applies a stricter rule, because a cache that cannot be
trusted must not answer with a digest at all. Here a state that cannot be
trusted means the host cannot enforce its bound, and that is reported
rather than hidden.
*/
function admissionDirectory(options: HostObservationAdmissionOptions): string | null {
    try {
        const root = options.directory ?? path.join(autodevRunDirectory(process.env), ADMISSION_DIRECTORY);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        if (lstatSync(root).isSymbolicLink()) return null;
        const physical = realpathSync(root);
        return isPrivateDirectory(physical) ? physical : null;
    } catch {
        return null;
    }
}

/**
Whether the process that owns a slot is still running. A slot whose owner
died is stale: the observation it admitted is over.
*/
function isSlotOwnerAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

interface SlotState {
    readonly kind: ObservationSlotKind;
    readonly pid: number;
    readonly ageMs: number;
}

function readSlot(directory: string, entry: string, now: number): SlotState | null {
    const file = path.join(directory, entry);
    try {
        const stat = lstatSync(file);
        if (!stat.isFile()) return null;
        const pid = Number(readFileSync(file, "utf8").trim());
        if (!Number.isSafeInteger(pid) || pid <= 0) return null;
        return { kind: entry.startsWith(`${SLOT_PREFIX}goal-`) ? "goal" : "command", pid, ageMs: now - stat.mtimeMs };
    } catch {
        return null;
    }
}

/**
The live slots of one kind, with the stale ones removed.
*/
function liveSlots(directory: string, kind: ObservationSlotKind, now: number): number {
    let live = 0;
    for (const entry of readdirSync(directory)) {
        if (!entry.startsWith(SLOT_PREFIX)) continue;
        const slot = readSlot(directory, entry, now);
        if (!slot || slot.kind !== kind) continue;
        if (slot.ageMs > MAX_SLOT_AGE_MS || !isSlotOwnerAlive(slot.pid)) {
            try {
                unlinkSync(path.join(directory, entry));
            } catch {
                // Another process reaped it first.
            }
            continue;
        }
        live++;
    }
    return live;
}

/**
Take the admission lock. The admission is short, so a contended lock is
retried briefly; a lock that stays contended means the count cannot be read
now, and the observation is refused rather than admitted blind.
*/
function isLockAcquired(descriptor: number): boolean {
    for (let attempt = 0; attempt < ADMISSION_LOCK_ATTEMPTS; attempt++) {
        try {
            flockSync(descriptor, "exnb");
            return true;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EWOULDBLOCK" && code !== "EAGAIN") return false;
        }
    }
    return false;
}

/**
Take one host-wide observation slot.

The caller releases the slot by calling `release`. When the shared state
cannot be used, the observation is refused rather than admitted without the
host's bound: a host that cannot enforce its bound must not pretend that
it did.
*/
export function acquireHostObservationSlot(kind: ObservationSlotKind, options: HostObservationAdmissionOptions = {}): HostObservationAdmission {
    const directory = admissionDirectory(options);
    if (!directory) return { admitted: false, reason: "shared_state_unavailable", directory: null };
    const goalSlots = options.goalSlots ?? DEFAULT_GOAL_SLOTS;
    const commandSlots = options.commandSlots ?? DEFAULT_COMMAND_SLOTS;
    const now = options.now ?? Date.now;
    let descriptor: number | undefined;
    try {
        descriptor = openSync(path.join(directory, LOCK_FILE), constants.O_RDWR | constants.O_CREAT | NO_FOLLOW, 0o600);
        if (!isLockAcquired(descriptor)) {
            closeSync(descriptor);
            descriptor = undefined;
            // The count cannot be read while another process holds the lock.
            // Refuse the observation rather than exceed the host's bound.
            return { admitted: false, reason: "host_capacity", directory };
        }
        const goalLive = liveSlots(directory, "goal", now());
        const commandLive = liveSlots(directory, "command", now());
        const granted: ObservationSlotKind | undefined =
            kind === "goal" && goalLive < goalSlots ? "goal" : commandLive < commandSlots ? "command" : undefined;
        if (!granted) {
            flockSync(descriptor, "un");
            closeSync(descriptor);
            descriptor = undefined;
            return { admitted: false, reason: "host_capacity", directory };
        }
        const file = path.join(directory, `${SLOT_PREFIX}${granted}-${process.pid}-${randomBytes(8).toString("hex")}`);
        const slot = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
        try {
            writeSync(slot, String(process.pid));
        } finally {
            closeSync(slot);
        }
        flockSync(descriptor, "un");
        closeSync(descriptor);
        descriptor = undefined;
        return {
            admitted: true,
            directory,
            release: () => {
                try {
                    unlinkSync(file);
                } catch {
                    // The slot was already reaped.
                }
            }
        };
    } catch {
        if (descriptor !== undefined) {
            try {
                closeSync(descriptor);
            } catch {
                // The descriptor is already closed.
            }
        }
        return { admitted: false, reason: "shared_state_unavailable", directory: null };
    }
}
