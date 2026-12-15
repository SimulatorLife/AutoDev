import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";

import { type ControlApiProviderCheck, controlApiProviderCheckSchema } from "@simulatorlife/autodev-core";
import { atomicWrite } from "@simulatorlife/autodev-data/files";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { createSerialQueue } from "../../shared/serial-queue.ts";

export const PERSISTED_STATE_SCHEMA = "autodev-router-persisted-state";
export const PERSISTED_STATE_VERSION = "v4";

export function defaultCodexHome(): string {
    return process.env.CODEX_HOME ?? `${process.env.HOME ?? process.cwd()}/.codex`;
}

export function defaultStateFile(): string {
    return process.env.CODEX_ROUTER_STATE_FILE ?? `${defaultCodexHome()}/codex-router-state.json`;
}

export function effectiveStateFile(customFile?: string | null): string {
    if (typeof customFile === "string" && customFile.trim()) {
        return customFile.trim();
    }
    return process.env.CODEX_ROUTER_STATE_FILE ?? defaultStateFile();
}

export interface StateProviderTelemetryEntry {
    attempts: number;
    successes: number;
    failures: number;
    skipped: number;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastFailureClass: string | null;
    lastFailure: unknown;
    lastCheck: ControlApiProviderCheck | null;
}

/**
A persisted operator check, or null when the saved value is not one.

The check is Core's contract, so Core's schema decides what one is: a record
this Runtime wrote is restored as it was, including the model listing the
check carried. A listing that no longer parses does not cost the check
itself -- the verdict, the failure class and the detail are the evidence an
operator reads -- so a record whose listing has drifted is restored without
it, and a record that is not a check at all is refused.
*/
function readProviderCheck(value: unknown): ControlApiProviderCheck | null {
    const check = controlApiProviderCheckSchema.safeParse(value);
    if (check.success) return check.data;
    if (value === null || typeof value !== "object") return null;
    const withoutListing: Record<string, unknown> = { ...value };
    delete withoutListing.models;
    const rest = controlApiProviderCheckSchema.safeParse(withoutListing);
    return rest.success ? rest.data : null;
}

function lookupCurrentEntry(
    currentCollection:
        | Map<string, StateProviderTelemetryEntry>
        | Record<string, StateProviderTelemetryEntry>
        | ((provider: string) => StateProviderTelemetryEntry | null | undefined),
    provider: string
): StateProviderTelemetryEntry | null | undefined {
    if (typeof currentCollection === "function") return currentCollection(provider);
    if (currentCollection instanceof Map) return currentCollection.get(provider);
    return currentCollection[provider];
}

function applyNumericFields(current: StateProviderTelemetryEntry, saved: Record<string, unknown>): void {
    for (const field of ["attempts", "successes", "failures", "skipped"] as const) {
        const value = saved[field];
        if (Number.isSafeInteger(value) && (value as number) >= 0) {
            current[field] = value as number;
        }
    }
}

function applyStringFields(current: StateProviderTelemetryEntry, saved: Record<string, unknown>): void {
    for (const field of ["lastAttemptAt", "lastSuccessAt", "lastFailureAt", "lastFailureClass"] as const) {
        const value = saved[field];
        if (value === null || typeof value === "string") {
            current[field] = value;
        }
    }
}

export function restoreProviderTelemetrySection(
    currentCollection:
        | Map<string, StateProviderTelemetryEntry>
        | Record<string, StateProviderTelemetryEntry>
        | ((provider: string) => StateProviderTelemetryEntry | null | undefined),
    savedSection: unknown
): void {
    if (!savedSection || typeof savedSection !== "object") return;
    for (const [provider, saved] of Object.entries(savedSection as Record<string, unknown>)) {
        if (!saved || typeof saved !== "object") continue;
        const current = lookupCurrentEntry(currentCollection, provider);
        if (!current) continue;
        const savedEntry = saved as Record<string, unknown>;
        applyNumericFields(current, savedEntry);
        applyStringFields(current, savedEntry);
        if (savedEntry.lastFailure === null || (savedEntry.lastFailure && typeof savedEntry.lastFailure === "object")) {
            current.lastFailure = savedEntry.lastFailure;
        }
        if ("lastCheck" in savedEntry) current.lastCheck = readProviderCheck(savedEntry.lastCheck);
    }
}

export interface RouterPersistenceSnapshot {
    schema: string;
    updatedAt: string;
    roleAssignments?: Record<string, unknown> | undefined;
    disabledProviders?: string[] | undefined;
    disabledModels?: string[] | undefined;
    providerTelemetry?: Record<string, unknown> | undefined;
    providerModelDiscovery?: unknown;
    usage?: unknown;
    concurrency?: unknown;
    subagents?: unknown;
    spawnFailures?: unknown;
    providerCooldowns?: unknown[] | undefined;
    recentEvents?: unknown[] | undefined;
    liveFeed?: unknown[] | undefined;
    correlation?: unknown;
    [key: string]: unknown;
}

export interface RouterPersistenceOptions {
    stateFile?: string | (() => string) | undefined;
    isMain?: boolean | undefined;
    debounceMs?: number | undefined;
    getSnapshot?: (() => Record<string, unknown>) | undefined;
    restoreSection?: ((section: string, value: unknown, fullParsed: Record<string, unknown>) => void) | undefined;
    onPostRestore?: ((parsed: Record<string, unknown>) => void) | undefined;
}

/**
How long a state write's temporary file may sit before it counts as abandoned.
*/
const ABANDONED_TEMPORARY_FILE_AGE_MS = 10 * 60_000;

const TEMPORARY_FILE_SUFFIX = /^\d+$/u;

/**
write-file-atomic names its temporary file "<state>.<number>".
*/
function isTemporaryStateFile(name: string, stateFileName: string): boolean {
    return name.startsWith(stateFileName + ".") && TEMPORARY_FILE_SUFFIX.test(name.slice(stateFileName.length + 1));
}

/**
Remove the temporary files of state writes that never finished.

A write goes to a temporary file beside the state file and is renamed over
it. A process that was killed between the two -- a crash, a SIGKILL, a test
process -- left its file behind, and nothing else ever removed it. A live
write touches its file within milliseconds, so only a file untouched for
ABANDONED_TEMPORARY_FILE_AGE_MS is removed.
*/
function removeAbandonedTemporaryFiles(stateFile: string): void {
    const directory = path.dirname(stateFile);
    const stateFileName = path.basename(stateFile);
    let names: string[];
    try {
        names = readdirSync(directory);
    } catch {
        return;
    }
    const cutoff = Date.now() - ABANDONED_TEMPORARY_FILE_AGE_MS;
    for (const name of names) {
        if (!isTemporaryStateFile(name, stateFileName)) continue;
        const file = path.join(directory, name);
        try {
            if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
        } catch {
            // Another process removed it first.
        }
    }
}

export class RouterPersistence {
    private readonly stateFileOption?: string | (() => string) | undefined;
    private isMain: boolean;
    private remotePersistNow?: ((file?: string) => Promise<boolean>) | null;
    private remoteSchedulePersist?: ((file?: string) => void) | null;
    private readonly debounceMs: number;
    private readonly getSnapshot?: (() => Record<string, unknown>) | undefined;
    private readonly restoreSectionCallback?: ((section: string, value: unknown, fullParsed: Record<string, unknown>) => void) | undefined;
    private readonly onPostRestoreCallback?: ((parsed: Record<string, unknown>) => void) | undefined;

    private persistTimeout: NodeJS.Timeout | null = null;
    private persistChain: Promise<boolean> = Promise.resolve(true);

    persistedStateUpdatedAt: string | null = null;

    constructor(options: RouterPersistenceOptions = {}) {
        this.stateFileOption = options.stateFile;
        this.isMain = options.isMain ?? true;
        this.debounceMs = options.debounceMs ?? 500;
        this.getSnapshot = options.getSnapshot;
        this.restoreSectionCallback = options.restoreSection;
        this.onPostRestoreCallback = options.onPostRestore;
    }

    private async writeState(targetFile: string): Promise<boolean> {
        try {
            await atomicWrite(targetFile, this.serialize(), { mode: 0o600 });
            this.persistedStateUpdatedAt = new Date().toISOString();
            return true;
        } catch (error) {
            writeErrorLine("Warning: could not persist router state to " + targetFile + ": " + errorMessage(error));
            return false;
        }
    }

    getStateFile(override?: string | null): string {
        if (typeof override === "string" && override.trim()) {
            return override.trim();
        }
        if (typeof this.stateFileOption === "function") {
            return this.stateFileOption();
        }
        return effectiveStateFile(this.stateFileOption);
    }

    serialize(customSnapshot?: Record<string, unknown>): string {
        const base = customSnapshot ?? (this.getSnapshot ? this.getSnapshot() : {});
        const payload: RouterPersistenceSnapshot = {
            schema: `${PERSISTED_STATE_SCHEMA}-${PERSISTED_STATE_VERSION}`,
            updatedAt: new Date().toISOString(),
            ...base
        };
        return JSON.stringify(payload, null, 2);
    }

    load(file?: string): boolean {
        const targetFile = this.getStateFile(file);
        removeAbandonedTemporaryFiles(targetFile);
        if (!existsSync(targetFile)) return false;
        try {
            const parsed = JSON.parse(readFileSync(targetFile, "utf8"));
            if (typeof parsed?.schema !== "string" || !parsed.schema.startsWith(PERSISTED_STATE_SCHEMA)) {
                return false;
            }

            if (this.restoreSectionCallback) {
                for (const [section, value] of Object.entries(parsed)) {
                    if (section === "schema" || section === "updatedAt") continue;
                    this.restoreSectionCallback(section, value, parsed);
                }
            }

            if (this.onPostRestoreCallback) {
                this.onPostRestoreCallback(parsed);
            }

            this.persistedStateUpdatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : null;
            return true;
        } catch (error) {
            writeErrorLine(`Warning: could not load router state from ${targetFile}: ${errorMessage(error)}`);
            return false;
        }
    }

    setIsMain(isMain: boolean): void {
        this.isMain = isMain;
        if (!isMain) this.cancelScheduledPersist();
    }

    setRemoteHandlers(
        handlers: {
            persistNow?: (file?: string) => Promise<boolean>;
            schedulePersist?: (file?: string) => void;
        } | null
    ): void {
        this.remotePersistNow = handlers?.persistNow ?? null;
        this.remoteSchedulePersist = handlers?.schedulePersist ?? null;
    }

    persistNow(file?: string): Promise<boolean> {
        if (this.persistTimeout) {
            clearTimeout(this.persistTimeout);
            this.persistTimeout = null;
        }
        if (this.remotePersistNow) {
            return this.remotePersistNow(file);
        }
        const targetFile = this.getStateFile(file);

        // Writes are serialized through the chain: a failed write does not
        // block the next one, but the next one never starts before this one.
        const previous = this.persistChain;
        this.persistChain = (async () => {
            try {
                await previous;
            } catch {
                // A failed write does not block the next write.
            }
            return this.writeState(targetFile);
        })();

        return this.persistChain;
    }

    schedulePersist(file?: string): void {
        if (this.remoteSchedulePersist) {
            this.remoteSchedulePersist(file);
            return;
        }
        if (!this.isMain || this.persistTimeout) return;
        this.persistTimeout = setTimeout(() => {
            this.persistTimeout = null;
            void this.persistNow(file);
        }, this.debounceMs);
    }

    cancelScheduledPersist(): void {
        if (!this.persistTimeout) {
            return;
        }

        clearTimeout(this.persistTimeout);
        this.persistTimeout = null;
    }

    getUpdatedAt(): string | null {
        return this.persistedStateUpdatedAt;
    }

    setUpdatedAt(value: string | null): void {
        this.persistedStateUpdatedAt = value;
    }
}

const persistenceManagerHolder: { manager: RouterPersistence | null } = { manager: null };

/**
The router's persistence manager, set by the router module (`http.ts`).

There is no implicit default. One used to be created on first use, with no
snapshot to write: anything that persisted before the router module was
loaded -- a Control API test, chiefly -- replaced
`$CODEX_HOME/codex-router-state.json` with an empty state. Run from a
maintainer's shell, that is the live router's file: every role
assignment, disabled provider and limit was gone the next time the router
started before it had saved again, and 91 such 94-byte writes were found
stranded beside it. A caller with no manager is a bug, and says so.
*/
export function getDefaultPersistenceManager(): RouterPersistence {
    if (!persistenceManagerHolder.manager)
        throw new Error("Router persistence is not configured: the router module sets it, and a test that persists must set its own.");
    return persistenceManagerHolder.manager;
}

/**
Set the manager, returning the one it replaces so a caller can restore it.
*/
export function setDefaultPersistenceManager(manager: RouterPersistence | null): RouterPersistence | null {
    const previous = persistenceManagerHolder.manager;
    persistenceManagerHolder.manager = manager;
    return previous;
}

export function serializeRouterState(customSnapshot?: Record<string, unknown>): string {
    return getDefaultPersistenceManager().serialize(customSnapshot);
}

export function didLoadRouterState(file?: string): boolean {
    return getDefaultPersistenceManager().load(file);
}

export async function persistRouterStateNow(file?: string): Promise<void> {
    await getDefaultPersistenceManager().persistNow(file);
}

export function scheduleRouterStatePersist(file?: string): void {
    getDefaultPersistenceManager().schedulePersist(file);
}

/**
Serializes every Runtime-owned mutation of persisted Router state so a
rollback can never overwrite a concurrent update.
*/
export const serializeRouterStateMutation = createSerialQueue();

/**
Persist the current Router policy before a mutation reports success.
*/
export async function persistRoutingPolicy(): Promise<void> {
    const persisted = await getDefaultPersistenceManager().persistNow();
    if (!persisted) throw new Error("Routing policy persistence failed.");
}
