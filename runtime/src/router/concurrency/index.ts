import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { parse as parseToml, TomlError } from "smol-toml";

import { createAgentActivityTracker } from "../../agents/agent-activity.ts";

export type AgentActivityTracker = ReturnType<typeof createAgentActivityTracker>;

export const PROCESS_FALLBACK_SESSION_KEY = "process-scope";
export const SUBAGENT_SLOT_KIND = "subagent_slot";

export interface ConcurrencyConfig {
    file: string;
    /**
  The limit the config file declares.
  
  Three states, and the third is the one that used to be missing. `null` is
  a file that was read and declares no limit -- the default deployment. A
  number is a file that was read and declares that limit. `undefined` is a
  file that was there and could not be read: nobody knows what it declares.
  
  `null` and `undefined` are different claims, and the deployment acts on
  the difference. A file that cannot be read leaves the router enforcing no
  limit at all, which is a cap the operator set silently disappearing -- so
  the state that says "nobody read it" has to survive all the way to the
  Console, which is where the operator would see it.
  */
    maxConcurrentThreadsPerSession: number | null | undefined;
}

/**
The reason a denial carries, whether the caller named it or recorded a record.
*/
function concurrencyDenialReason(input: string | ConcurrencyDenialRecord): string {
    return typeof input === "string" ? input : (input.reason ?? "unknown");
}

export interface ConcurrencyDenialRecord {
    timestamp?: string;
    reason: string;
    sessionKey?: string;
    [key: string]: unknown;
}

/**
Where the limit in force came from.

The operator has to be able to tell three things apart: a limit a stored
override put in place, a limit the config file declares, and no limit
declared by anything the Runtime could read. The published word says which,
so the Console does not have to infer it.
*/
export type ConcurrencyLimitSource = "stored_override" | "config_file" | "default";

/**
Which config file the router read.

A different fact from the limit's source: this one answers "which file did
the router consult", and the limit's source answers "what did that file say".
One word cannot carry both, and when it tried, the consumer read the file's
location as the limit's source and was wrong about every limit the operator
had configured.
*/
export type ConcurrencyConfigFileSource = "default_codex_home" | "env_override";

export interface ConcurrencyTelemetry {
    denials: number;
    denialsByReason: Record<string, number>;
    lastDenial: ConcurrencyDenialRecord | null;
}

export interface ConcurrencyStatus {
    scope: string;
    /**
  Where the limit in force came from.
  
  `stored_override` is a stored override, `config_file` is the limit the
  config file declares, and `default` is nothing that could be read
  declaring a limit. The operator reads this word to know whether the cap in
  force is theirs, so it names the limit's source rather than the file's
  location.
  */
    configSource: ConcurrencyLimitSource;
    /**
  Which config file the router read. A different fact from the limit's source.
  */
    configFileSource: ConcurrencyConfigFileSource;
    configFileExists: boolean;
    /**
  The limit the config file declares.
  
  `undefined` means the file was there and could not be read, so the limit
  in force (`effectivePerSessionLimit`) is not the one that was configured.
  It travels as an absent field rather than as `null`, because `null` is a
  file that declares no limit.
  */
    maxConcurrentThreadsPerSession?: number | null;
    effectivePerSessionLimit: number | null;
    activeSubagentThreads: number;
    activeSessions: number;
    processFallbackActiveThreads: number;
    processFallbackEnforcement: boolean;
    denials: number;
    denialsByReason: Record<string, number>;
    lastDenial: ConcurrencyDenialRecord | null;
    revision: number;
}

export interface ConcurrencyManagerOptions {
    agentActivity: AgentActivityTracker;
    configFile?: string;
    configFileSource?: ConcurrencyConfigFileSource;
    initialConfig?: ConcurrencyConfig;
}

export function defaultCodexConfigFile(): string {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
    return process.env.CODEX_ROUTER_CODEX_CONFIG_FILE ?? `${codexHome}/config.toml`;
}

const CONCURRENCY_KEY = "max_concurrent_threads_per_session";

class InvalidConcurrencySettingError extends Error {}

/**
The limit a parsed TOML document declares, or null when it declares none.

A document that parsed but declares something that is not a usable limit --
`agents` that is not a table, or a value that is not a non-negative safe
integer -- is not a confirmed absent cap, so it throws and is reported as unread.
Integers smol-toml cannot represent losslessly already fail the parse.
`max_threads` is a legacy alias and is not consulted.
*/
function declaredLimit(document: Record<string, unknown>): number | null {
    const agents = document.agents;
    if (agents === undefined) return null;
    if (typeof agents !== "object" || agents === null || Array.isArray(agents)) {
        throw new InvalidConcurrencySettingError("agents must be a table");
    }
    const value = (agents as Record<string, unknown>)[CONCURRENCY_KEY];
    if (value === undefined) return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new InvalidConcurrencySettingError(`${CONCURRENCY_KEY} must be a non-negative safe integer`);
    }
    return value;
}

const FS_ERROR_CODE = /^[A-Z0-9_]+$/;

/**
A warning-safe reason for an unread config, safe by construction: only our
own setting errors, a generic TOML category, or a filesystem error code are
logged. Parser errors quote the offending document line and the config can
hold credentials, so no other thrown message is ever echoed.
*/
function unreadReason(error: unknown): string {
    if (error instanceof InvalidConcurrencySettingError) return error.message;
    if (error instanceof TomlError) return "invalid TOML syntax";
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && FS_ERROR_CODE.test(code)) {
        return "filesystem error " + code;
    }
    return "unexpected error";
}

export function parseConcurrencyConfig(file = defaultCodexConfigFile()): ConcurrencyConfig {
    const result: ConcurrencyConfig = {
        file,
        maxConcurrentThreadsPerSession: null
    };
    if (!existsSync(file)) return result;
    try {
        result.maxConcurrentThreadsPerSession = declaredLimit(parseToml(readFileSync(file, "utf8")));
    } catch (error) {
        // The file is there and could not be read as a valid declaration -- an I/O
        // failure, a TOML syntax error, or a setting that is not a usable limit --
        // so nobody knows what it declares. `undefined` is that state; `null` is a
        // file that declares no limit, and a cap the operator set is not the same
        // thing as a cap that was never read.
        result.maxConcurrentThreadsPerSession = undefined;
        writeErrorLine(`Warning: could not read Codex concurrency config from ${file}: ${unreadReason(error)}`);
    }
    return result;
}

export interface SharedConcurrencyMutator {
    patchLimit(options: {
        storedLimit: number | null | undefined;
        resetToConfigFile: boolean;
        expectedRevision?: number;
    }): Promise<{ ok: true; revision: number } | { ok: false; conflict: true; currentRevision: number } | { ok: false; persistenceFailed: true }>;
    recordDenial?(input: string | ConcurrencyDenialRecord, at: number | string): void;
    resetTelemetry?(): void;
    syncLocalSlots?(slotsBySession: Record<string, number>): void;
}

export class ConcurrencyManager {
    private readonly agentActivity: AgentActivityTracker;
    private readonly config: ConcurrencyConfig;
    private readonly configFileSource: ConcurrencyConfigFileSource;
    private readonly openSubagentSlots = new Map<string, string[]>();
    private readonly externalSlotCountsBySession = new Map<string, number>();
    private sharedMutator: SharedConcurrencyMutator | null = null;
    private isApplyingSharedSync = false;
    private subagentSlotSequence = 0;
    private storedLimit: number | null | undefined = undefined;
    public revision = 1;
    public readonly telemetry: ConcurrencyTelemetry = {
        denials: 0,
        denialsByReason: {},
        lastDenial: null
    };

    constructor(options: ConcurrencyManagerOptions) {
        this.agentActivity = options.agentActivity;
        this.config = options.initialConfig ?? parseConcurrencyConfig(options.configFile);
        this.configFileSource = options.configFileSource ?? (process.env.CODEX_ROUTER_CODEX_CONFIG_FILE ? "env_override" : "default_codex_home");
    }

    private emitLocalSlots(): void {
        if (this.isApplyingSharedSync || !this.sharedMutator?.syncLocalSlots) return;
        const summary: Record<string, number> = {};
        for (const [sessionKey, stack] of this.openSubagentSlots) {
            if (stack.length > 0) summary[sessionKey] = stack.length;
        }
        this.sharedMutator.syncLocalSlots(summary);
    }

    get configFile(): string {
        return this.config.file;
    }

    effectivePerSessionLimit(): number | null {
        if (this.storedLimit !== undefined) {
            return this.storedLimit;
        }
        // A config file nobody read declares no enforceable limit, so the router
        // admits without a cap -- but the status says so separately, because the
        // cap that was configured is not the cap that is in force.
        return this.config.maxConcurrentThreadsPerSession ?? null;
    }

    setMaxConcurrentThreadsPerSession(
        limit: number | null,
        expectedRevision?: number
    ): { ok: true; revision: number } | { ok: false; conflict: true; currentRevision: number } {
        if (expectedRevision !== undefined && expectedRevision !== this.revision) {
            return { ok: false, conflict: true, currentRevision: this.revision };
        }
        this.storedLimit = limit;
        this.revision += 1;
        return { ok: true, revision: this.revision };
    }

    clearStoredLimit(expectedRevision?: number): { ok: true; revision: number } | { ok: false; conflict: true; currentRevision: number } {
        if (expectedRevision !== undefined && expectedRevision !== this.revision) {
            return { ok: false, conflict: true, currentRevision: this.revision };
        }
        this.storedLimit = undefined;
        this.revision += 1;
        return { ok: true, revision: this.revision };
    }

    setSharedMutator(mutator: SharedConcurrencyMutator | null): void {
        this.sharedMutator = mutator;
    }

    get hasSharedMutator(): boolean {
        return this.sharedMutator !== null;
    }

    setExternalSlotCounts(counts: Record<string, number>): void {
        this.externalSlotCountsBySession.clear();
        for (const [sessionKey, count] of Object.entries(counts)) {
            if (typeof count === "number" && Number.isFinite(count) && count > 0) {
                this.externalSlotCountsBySession.set(sessionKey, count);
            }
        }
    }

    applySharedSyncState(state: {
        storedLimit: number | null | undefined;
        revision: number;
        denials: number;
        denialsByReason: Record<string, number>;
        lastDenial: ConcurrencyDenialRecord | null;
        externalSlotCounts: Record<string, number>;
    }): void {
        this.isApplyingSharedSync = true;
        try {
            this.storedLimit = state.storedLimit;
            this.revision = state.revision;
            this.telemetry.denials = state.denials;
            this.telemetry.denialsByReason = { ...state.denialsByReason };
            this.telemetry.lastDenial = state.lastDenial;
            this.setExternalSlotCounts(state.externalSlotCounts);
        } finally {
            this.isApplyingSharedSync = false;
        }
    }

    async setMaxConcurrentThreadsPerSessionShared(
        limit: number | null,
        expectedRevision?: number
    ): ReturnType<SharedConcurrencyMutator["patchLimit"]> {
        if (this.sharedMutator) {
            const outcome = await this.sharedMutator.patchLimit({
                storedLimit: limit,
                resetToConfigFile: false,
                ...(expectedRevision !== undefined && { expectedRevision })
            });
            if (outcome.ok) {
                this.storedLimit = limit;
                this.revision = outcome.revision;
            }
            return outcome;
        }
        return this.setMaxConcurrentThreadsPerSession(limit, expectedRevision);
    }

    async clearStoredLimitShared(expectedRevision?: number): ReturnType<SharedConcurrencyMutator["patchLimit"]> {
        if (this.sharedMutator) {
            const outcome = await this.sharedMutator.patchLimit({
                storedLimit: undefined,
                resetToConfigFile: true,
                ...(expectedRevision !== undefined && { expectedRevision })
            });
            if (outcome.ok) {
                this.storedLimit = undefined;
                this.revision = outcome.revision;
            }
            return outcome;
        }
        return this.clearStoredLimit(expectedRevision);
    }

    activeSubagentThreads(at?: number): number {
        let externalTotal = 0;
        for (const count of this.externalSlotCountsBySession.values()) {
            externalTotal += count;
        }
        return this.agentActivity.countLive({ kind: SUBAGENT_SLOT_KIND }, at) + externalTotal;
    }

    tryAcquireSubagentSlot(sessionKey: string): string | null {
        const localActive = this.agentActivity.countLive({
            kind: SUBAGENT_SLOT_KIND,
            tag: sessionKey
        });
        const externalActive = this.externalSlotCountsBySession.get(sessionKey) ?? 0;
        const sessionActive = localActive + externalActive;
        const perSessionLimit = this.effectivePerSessionLimit();
        if (perSessionLimit !== null && sessionActive >= perSessionLimit) {
            return "max_concurrent_threads_per_session";
        }
        this.subagentSlotSequence += 1;
        const subject = `${SUBAGENT_SLOT_KIND}:${sessionKey}:${this.subagentSlotSequence}`;
        this.agentActivity.beginRequest(subject, {
            requestId: subject,
            kind: SUBAGENT_SLOT_KIND,
            tag: sessionKey,
            origin: "subagent"
        });
        const stack = this.openSubagentSlots.get(sessionKey) ?? [];
        stack.push(subject);
        this.openSubagentSlots.set(sessionKey, stack);
        this.emitLocalSlots();
        return null;
    }

    releaseSubagentSlot(sessionKey: string): void {
        const stack = this.openSubagentSlots.get(sessionKey);
        if (!stack || stack.length === 0) return;
        const subject = stack.pop()!;
        if (stack.length === 0) this.openSubagentSlots.delete(sessionKey);
        this.agentActivity.finish(subject, {
            requestId: subject,
            outcome: "success"
        });
        this.emitLocalSlots();
    }

    touchOpenSubagentSlots(sessionKey: string): void {
        const stack = this.openSubagentSlots.get(sessionKey);
        if (!stack) return;
        for (const subject of stack) {
            this.agentActivity.touch(subject);
        }
    }

    recordConcurrencyDenial(input: string | ConcurrencyDenialRecord, at: number | string = new Date().toISOString()): void {
        const reason = concurrencyDenialReason(input);
        this.telemetry.denials += 1;
        this.telemetry.denialsByReason[reason] = (this.telemetry.denialsByReason[reason] ?? 0) + 1;
        if (typeof input === "object" && input !== null) {
            const timestamp = typeof at === "number" ? new Date(at).toISOString() : (input.timestamp ?? at);
            this.telemetry.lastDenial = {
                ...input,
                timestamp,
                reason
            };
        } else {
            this.telemetry.lastDenial = {
                timestamp: typeof at === "number" ? new Date(at).toISOString() : at,
                reason
            };
        }
        if (!this.isApplyingSharedSync) {
            this.sharedMutator?.recordDenial?.(input, at);
        }
    }

    resetConcurrencyTelemetry(): void {
        this.openSubagentSlots.clear();
        this.externalSlotCountsBySession.clear();
        this.agentActivity.reset();
        this.telemetry.denials = 0;
        this.telemetry.denialsByReason = {};
        this.telemetry.lastDenial = null;
        if (!this.isApplyingSharedSync) {
            this.sharedMutator?.resetTelemetry?.();
        }
    }

    restoreTelemetry(saved?: Partial<ConcurrencyTelemetry> | null): void {
        if (!saved || typeof saved !== "object") return;
        if (Number.isSafeInteger(saved.denials) && (saved.denials as number) >= 0) {
            this.telemetry.denials = saved.denials as number;
        }
        if (saved.denialsByReason && typeof saved.denialsByReason === "object") {
            this.telemetry.denialsByReason = { ...saved.denialsByReason };
        }
        if (saved.lastDenial === null || (saved.lastDenial && typeof saved.lastDenial === "object")) {
            this.telemetry.lastDenial = saved.lastDenial;
        }
    }

    persistenceSnapshot(): Record<string, unknown> {
        return {
            ...this.telemetry,
            storedLimit: this.storedLimit,
            revision: this.revision
        };
    }

    restorePersistence(saved?: Record<string, unknown> | null): void {
        if (!saved || typeof saved !== "object") return;
        this.restoreTelemetry(saved);
        if ("storedLimit" in saved) {
            const value = saved.storedLimit;
            if (value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
                this.storedLimit = value as number | null;
            } else if (value === undefined) {
                this.storedLimit = undefined;
            }
        }
        if (typeof saved.revision === "number" && Number.isSafeInteger(saved.revision)) {
            this.revision = saved.revision;
        }
    }

    concurrencyStatus(at = Date.now()): ConcurrencyStatus {
        const processFallbackActiveThreads =
            this.agentActivity.countLive({ kind: SUBAGENT_SLOT_KIND, tag: PROCESS_FALLBACK_SESSION_KEY }, at) +
            (this.externalSlotCountsBySession.get(PROCESS_FALLBACK_SESSION_KEY) ?? 0);
        const localSessions = this.agentActivity.distinctTags({ kind: SUBAGENT_SLOT_KIND }, at);
        const combinedSessions = new Set(localSessions);
        for (const [sessionKey, count] of this.externalSlotCountsBySession) {
            if (count > 0) combinedSessions.add(sessionKey);
        }
        const isStored = this.storedLimit !== undefined;
        const configuredLimit = this.config.maxConcurrentThreadsPerSession;
        // Where the limit in force came from. A stored override wins outright; a
        // config file that declares a number is the source; and anything else --
        // a file that declares no limit, or a file nobody could read -- leaves no
        // declared limit in force, so the router's default is what is running.
        const configSource: ConcurrencyLimitSource = isStored ? "stored_override" : typeof configuredLimit === "number" ? "config_file" : "default";
        return {
            scope: "router-admitted-child-requests",
            configSource,
            configFileSource: this.configFileSource,
            configFileExists: existsSync(this.config.file),
            // The configured limit travels only when it was read. A file that could
            // not be read leaves the field absent rather than `null`, because `null`
            // is a file that declares no limit -- and the difference is the
            // difference between "the operator configured no cap" and "nobody read
            // the cap the operator configured".
            ...(configuredLimit !== undefined && {
                maxConcurrentThreadsPerSession: configuredLimit
            }),
            effectivePerSessionLimit: this.effectivePerSessionLimit(),
            activeSubagentThreads: this.activeSubagentThreads(at),
            activeSessions: combinedSessions.size,
            processFallbackActiveThreads,
            processFallbackEnforcement: processFallbackActiveThreads > 0,
            denials: this.telemetry.denials,
            denialsByReason: { ...this.telemetry.denialsByReason },
            lastDenial: this.telemetry.lastDenial,
            revision: this.revision
        };
    }
}

const concurrencyManagerHolder: { manager: ConcurrencyManager | null } = { manager: null };

export function getDefaultConcurrencyManager(): ConcurrencyManager {
    if (!concurrencyManagerHolder.manager) {
        concurrencyManagerHolder.manager = new ConcurrencyManager({
            agentActivity: createAgentActivityTracker()
        });
    }
    return concurrencyManagerHolder.manager;
}

export function setDefaultConcurrencyManager(manager: ConcurrencyManager | null): void {
    concurrencyManagerHolder.manager = manager;
}
