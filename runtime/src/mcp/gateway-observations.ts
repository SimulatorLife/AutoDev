/**
The shared MCP gateway's own observations of the tool calls it serves.

Every MCP tool call an agent makes -- from any provider, role or workspace --
passes through the gateway's backend pool, so the gateway is the one producer
that sees each call complete. It keeps a bounded per-server ledger (calls,
failures, durations, the roles that called and the tools called) for the life
of the gateway process and publishes it as a private file in its own
directory. The Control API reads that file for `/control/mcp-runtime`; it never
reaches into the gateway process.

The completed-call ledger holds names and counts only. The separate
in-flight projection contains bounded, verified role/workspace/session
labels when known, never arguments, results, raw paths, conversation IDs,
JSON-RPC IDs or error text.
*/
import path from "node:path";

import {
    areNativeTaskScopesReconciled,
    type CommandSchedulerEvidence,
    commandSchedulerEvidenceSchema,
    type ControlApiMcpRuntimeServer,
    MAX_MCP_IN_FLIGHT_SCOPES,
    MAX_NATIVE_TASK_SCOPES,
    mcpInFlightSchema,
    type mcpInFlightScopeSchema,
    type NativeTaskCounts,
    nativeTaskCountsSchema,
    type NativeTaskScope,
    type NativeTaskScopes,
    nativeTaskScopesSchema,
    type NativeTaskStatus,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { isProcessAlive } from "@simulatorlife/autodev-data/subprocess";
import { safeAutoDevelopmentAgentRole } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { safeAutoDevelopmentWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";
import { z } from "zod";

import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { assertPrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";

const MCP_GATEWAY_OBSERVATIONS_SCHEMA = "autodev-mcp-gateway-observations-v5";

/**
Bounds that keep the ledger finite whatever the catalogue holds.
*/
const MAX_SERVERS = 256;
const MAX_ENTRIES_PER_SERVER = 256;

/**
How long the published file may lag the ledger after a call completes.
*/
const PUBLISH_DELAY_MS = 1000;
// Idle gateways must publish too: a successful old call and an existing
// PID do not establish that the observer is still making progress.
const HEARTBEAT_INTERVAL_MS = 2000;
const OBSERVATION_MAX_AGE_MS = 10_000;

export type GatewayCallStatus = "ok" | "error";

export interface GatewayLastCall {
    readonly at: string;
    readonly status: GatewayCallStatus;
}

/**
One completed `tools/call`, as the gateway saw it.
*/
interface GatewayToolIdentity {
    readonly server: string;
    readonly tool: string;
    /**
  The role the call's admission verified, or null when it verified none.
  */
    readonly role: string | null;
}

export interface GatewayToolCall extends GatewayToolIdentity {
    readonly status: GatewayCallStatus;
    readonly durationMs: number;
}

export interface GatewayInvocation extends GatewayToolIdentity {
    readonly workspace: string | null;
    readonly sessionId: string | null;
}

/**
Retain only the bounded labels supplied by the verified call boundary.
*/
export function gatewayInvocation(invocation: GatewayInvocation): GatewayInvocation {
    return {
        server: invocation.server,
        tool: invocation.tool,
        role: safeAutoDevelopmentAgentRole(invocation.role) ?? null,
        workspace: safeAutoDevelopmentWorkspaceKey(invocation.workspace) ?? null,
        sessionId: safeAutoDevelopmentSessionId(invocation.sessionId) ?? null
    };
}

export const gatewayCallStatusSchema = z.enum(["ok", "error"]);
const countSchema = z.number().int().nonnegative();

const roleSchema = z
    .object({
        role: z.string().min(1),
        lastCallAt: z.iso.datetime(),
        lastStatus: gatewayCallStatusSchema
    })
    .strict();

const toolSchema = z
    .object({
        name: z.string().min(1),
        calls: countSchema,
        failures: countSchema
    })
    .strict();

const serverSchema = z
    .object({
        name: z.string().min(1),
        calls: countSchema,
        failures: countSchema,
        totalDurationMs: z.number().nonnegative(),
        lastCallAt: z.iso.datetime(),
        lastStatus: gatewayCallStatusSchema,
        roles: z.array(roleSchema),
        tools: z.array(toolSchema)
    })
    .strict();

export function nativeTaskCounts(): NativeTaskCounts {
    return {
        working: 0,
        input_required: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        terminal_unknown: 0,
        uncertainBackends: 0
    };
}

export function mergeNativeTaskCounts(counts: Iterable<NativeTaskCounts>): NativeTaskCounts {
    const total = nativeTaskCounts();
    const keys = Object.keys(total) as (keyof NativeTaskCounts)[];
    for (const entry of counts) {
        for (const key of keys) total[key] += entry[key];
    }
    return total;
}

export type NativeTaskObservation =
    | {
          readonly identity: GatewayInvocation;
          readonly status: NativeTaskStatus;
      }
    | { readonly status: "uncertainBackends" };

export interface NativeTaskEvidence {
    readonly counts: NativeTaskCounts;
    readonly attribution: NativeTaskScopes;
}

/**
One bounded projection across all backend controllers. Count every retained
pin even if its distinct attribution scope cannot be retained. Uncertain
creation is counted in backends, never as a fabricated task.
*/
export function collectNativeTaskEvidence(observations: Iterable<NativeTaskObservation>): NativeTaskEvidence {
    const counts = nativeTaskCounts();
    const scopes = new Map<string, NativeTaskScope>();
    let overflowTasks = 0;
    for (const observation of observations) {
        counts[observation.status] += 1;
        if (observation.status === "uncertainBackends") continue;
        const identity = gatewayInvocation(observation.identity);
        const key = JSON.stringify([identity, observation.status]);
        const existing = scopes.get(key);
        if (existing) existing.count += 1;
        else if (scopes.size < MAX_NATIVE_TASK_SCOPES) scopes.set(key, { ...identity, status: observation.status, count: 1 });
        else overflowTasks += 1;
    }
    return {
        counts,
        attribution: {
            scopes: scopes.values().toArray(),
            overflowTasks
        }
    };
}

const observationsSchema = z
    .object({
        schema: z.literal(MCP_GATEWAY_OBSERVATIONS_SCHEMA),
        pid: z.number().int().positive(),
        startedAt: z.iso.datetime(),
        publishedAt: z.iso.datetime(),
        publisher: z.enum(["running", "stopped"]),
        inFlight: mcpInFlightSchema.nullable(),
        nativeTasks: nativeTaskCountsSchema.nullable(),
        nativeTaskScopes: nativeTaskScopesSchema.nullable(),
        commandScheduler: commandSchedulerEvidenceSchema.nullable().optional(),
        servers: z.array(serverSchema)
    })
    .strict()
    .refine(
        ({ nativeTasks, nativeTaskScopes }) => areNativeTaskScopesReconciled(nativeTasks, nativeTaskScopes),
        "Native Task scope counts must reconcile with retained Task totals"
    );

export type GatewayObservations = z.infer<typeof observationsSchema>;

interface ServerLedger {
    calls: number;
    failures: number;
    totalDurationMs: number;
    lastCallAt: string;
    lastStatus: GatewayCallStatus;
    readonly roles: Map<string, { lastCallAt: string; lastStatus: GatewayCallStatus }>;
    readonly tools: Map<string, { calls: number; failures: number }>;
}

const COLLATOR = new Intl.Collator();

/**
The gateway's ledger. `onRecord` runs when pending or completed call
evidence changes, so the publisher owns persistence and the pool does not.
*/
export class GatewayCallObservations {
    readonly #servers = new Map<string, ServerLedger>();
    readonly #inFlight = new Map<string, z.infer<typeof mcpInFlightScopeSchema>>();
    #overflowCalls = 0;
    readonly #startedAt: string;
    readonly #now: () => Date;
    readonly #onRecord: () => void;

    constructor(options: { readonly now?: () => Date; readonly onRecord?: () => void } = {}) {
        this.#now = options.now ?? (() => new Date());
        this.#onRecord = options.onRecord ?? (() => {});
        this.#startedAt = this.#now().toISOString();
    }

    #serverLedger(name: string, at: string, status: GatewayCallStatus): ServerLedger | null {
        const existing = this.#servers.get(name);
        if (existing) return existing;
        if (this.#servers.size >= MAX_SERVERS) return null;
        const created: ServerLedger = {
            calls: 0,
            failures: 0,
            totalDurationMs: 0,
            lastCallAt: at,
            lastStatus: status,
            roles: new Map(),
            tools: new Map()
        };
        this.#servers.set(name, created);
        return created;
    }

    /**
  Account for one admitted tools/call RPC until its reply, timeout, lost
  transport or cancellation settles. Each invocation owns its completion
  closure; identical client request IDs and concurrent scopes cannot
  remove one another. Native task creation is an RPC, not evidence that
  the asynchronous task continues executing after its reply.
  */
    begin(invocation: GatewayInvocation): (status: GatewayCallStatus) => void {
        const identity = gatewayInvocation(invocation);
        const key = JSON.stringify(identity);
        const current = this.#inFlight.get(key);
        const isTracked = current !== undefined || this.#inFlight.size < MAX_MCP_IN_FLIGHT_SCOPES;
        if (isTracked) {
            this.#inFlight.set(key, {
                ...identity,
                count: (current?.count ?? 0) + 1
            });
        } else {
            this.#overflowCalls += 1;
        }
        this.#onRecord();
        const startedAt = performance.now();
        let isFinished = false;
        return (status) => {
            if (isFinished) return;
            isFinished = true;
            if (isTracked) {
                const active = this.#inFlight.get(key);
                if (active && active.count > 1) active.count -= 1;
                else this.#inFlight.delete(key);
            } else {
                this.#overflowCalls -= 1;
            }
            this.record({
                server: identity.server,
                tool: identity.tool,
                role: identity.role,
                status,
                durationMs: performance.now() - startedAt
            });
        };
    }

    record(call: GatewayToolCall): void {
        const at = this.#now().toISOString();
        const server = this.#serverLedger(call.server, at, call.status);
        if (!server) {
            // Even when the historical server cap is reached, the in-flight
            // projection changed and must be published.
            this.#onRecord();
            return;
        }
        server.calls += 1;
        if (call.status === "error") server.failures += 1;
        if (Number.isFinite(call.durationMs) && call.durationMs > 0) server.totalDurationMs += call.durationMs;
        server.lastCallAt = at;
        server.lastStatus = call.status;
        if (call.role && (server.roles.has(call.role) || server.roles.size < MAX_ENTRIES_PER_SERVER))
            server.roles.set(call.role, { lastCallAt: at, lastStatus: call.status });
        const tool = server.tools.get(call.tool);
        if (tool) {
            tool.calls += 1;
            if (call.status === "error") tool.failures += 1;
        } else if (server.tools.size < MAX_ENTRIES_PER_SERVER) {
            server.tools.set(call.tool, {
                calls: 1,
                failures: call.status === "error" ? 1 : 0
            });
        }
        this.#onRecord();
    }

    /**
    How a role's last call to a server ended since this gateway started, in
    whichever workspace it was, or null when there was none.
    */
    lastCall(server: string, role: string): GatewayLastCall | null {
        const seen = this.#servers.get(server)?.roles.get(role);
        return seen ? { at: seen.lastCallAt, status: seen.lastStatus } : null;
    }

    snapshot(
        publisher: GatewayObservations["publisher"] = "running",
        nativeTasks: NativeTaskEvidence | null = null,
        commandScheduler: CommandSchedulerEvidence | null = null
    ): GatewayObservations {
        return {
            schema: MCP_GATEWAY_OBSERVATIONS_SCHEMA,
            pid: process.pid,
            startedAt: this.#startedAt,
            publishedAt: this.#now().toISOString(),
            publisher,
            nativeTasks: publisher === "running" ? (nativeTasks?.counts ?? null) : null,
            nativeTaskScopes: publisher === "running" ? (nativeTasks?.attribution ?? null) : null,
            commandScheduler: publisher === "running" ? commandScheduler : null,
            inFlight:
                publisher === "running"
                    ? {
                          scopes: [...this.#inFlight].sort(([left], [right]) => COLLATOR.compare(left, right)).map(([, scope]) => ({ ...scope })),
                          overflowCalls: this.#overflowCalls
                      }
                    : null,
            servers: [...this.#servers]
                .sort(([left], [right]) => COLLATOR.compare(left, right))
                .map(([name, server]) => ({
                    name,
                    calls: server.calls,
                    failures: server.failures,
                    totalDurationMs: server.totalDurationMs,
                    lastCallAt: server.lastCallAt,
                    lastStatus: server.lastStatus,
                    roles: [...server.roles].sort(([left], [right]) => COLLATOR.compare(left, right)).map(([role, seen]) => ({ role, ...seen })),
                    tools: [...server.tools]
                        .sort(([left], [right]) => COLLATOR.compare(left, right))
                        .map(([tool, counts]) => ({ name: tool, ...counts }))
                }))
        };
    }
}

function mcpGatewayObservationsFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "observations.json");
}

/**
Publish at start, after coalesced calls, periodically even when idle, and
once with a stopped marker on close. The timestamp advances only in the
file successfully written by the publisher; a failed write cannot renew
the reader's freshness evidence.
*/
export function publishedGatewayCallObservations(
    codexHome: string,
    options: {
        readonly delayMs?: number;
        readonly heartbeatMs?: number;
        readonly now?: () => Date;
        readonly nativeTasks?: () => NativeTaskEvidence | null;
        readonly commandScheduler?: () => CommandSchedulerEvidence | null;
    } = {}
): { readonly observations: GatewayCallObservations; close(): void } {
    const file = mcpGatewayObservationsFile(codexHome);
    let timer: NodeJS.Timeout | null = null;
    let isClosed = false;
    const publish = (): void => {
        if (timer) clearTimeout(timer);
        timer = null;
        try {
            const nativeTasks = isClosed ? null : (options.nativeTasks?.() ?? null);
            const commandScheduler = isClosed ? null : (options.commandScheduler?.() ?? null);
            privateWrite(file, JSON.stringify(observations.snapshot(isClosed ? "stopped" : "running", nativeTasks, commandScheduler)) + "\n");
        } catch {
            // Publishing is evidence, never a reason to fail the call it observes.
            // The previous successful snapshot will age out at the reader.
        }
    };
    const observations = new GatewayCallObservations({
        ...(options.now && { now: options.now }),
        onRecord: () => {
            if (isClosed) return;
            timer ??= setTimeout(publish, options.delayMs ?? PUBLISH_DELAY_MS);
            timer.unref();
        }
    });
    publish();
    const heartbeat = setInterval(publish, options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    return {
        observations,
        close: () => {
            if (isClosed) return;
            isClosed = true;
            clearInterval(heartbeat);
            publish();
        }
    };
}

/**
The observations the installed gateway last published, or null when it has
published none (or none that is valid). Stale pending counts are suppressed;
completed-call history remains available for stale projection.
*/
export function readMcpGatewayObservations(codexHome: string): GatewayObservations | null {
    try {
        assertPrivateDirectory(mcpGatewayDirectory(codexHome));
        const text = privateRead(mcpGatewayObservationsFile(codexHome));
        if (!text) return null;
        const parsed = observationsSchema.safeParse(JSON.parse(text));
        if (!parsed.success) return null;
        return areMcpGatewayObservationsFresh(parsed.data)
            ? parsed.data
            : {
                  ...parsed.data,
                  inFlight: null,
                  nativeTasks: null,
                  nativeTaskScopes: null,
                  commandScheduler: null
              };
    } catch {
        return null;
    }
}

/**
A live observation requires a recent successful publication, a running
publisher marker, and a live PID. The heartbeat is observer freshness,
not a probe of every backend's current readiness.
*/
function areMcpGatewayObservationsFresh(
    observations: GatewayObservations,
    isAlive: (pid: number) => boolean = isProcessAlive,
    now: number = Date.now()
): boolean {
    const publishedAt = Date.parse(observations.publishedAt);
    const age = now - publishedAt;
    return (
        observations.publisher === "running" &&
        publishedAt >= Date.parse(observations.startedAt) &&
        age >= 0 &&
        age <= OBSERVATION_MAX_AGE_MS &&
        isAlive(observations.pid)
    );
}

/**
Keep completed call evidence when its publisher stops or stalls, but mark
every verdict stale. An empty stale ledger is unavailable, not observed
zero. A fresh verdict still describes the last observed call only.
*/
export function mcpRuntimeServersFromGateway(
    observations: GatewayObservations,
    isAlive: (pid: number) => boolean = isProcessAlive,
    now: number = Date.now()
): ControlApiMcpRuntimeServer[] | null {
    const isLive = areMcpGatewayObservationsFresh(observations, isAlive, now);
    if (!isLive && observations.servers.length === 0) return null;
    const verdict = (status: GatewayCallStatus) => (isLive ? (status === "ok" ? "ready" : "error") : "stale");
    return observations.servers.map((server) => ({
        name: server.name,
        health: verdict(server.lastStatus),
        lastSeenAt: server.lastCallAt,
        lastStatus: server.lastStatus,
        // The gateway answers initialization and discovery from its own cache,
        // so it publishes no attempt count rather than a count that means
        // nothing.
        initAttempts: null,
        toolDiscoveryAttempts: null,
        failures: server.failures,
        toolCalls: server.calls,
        averageDurationMs: server.calls > 0 ? Math.round(server.totalDurationMs / server.calls) : 0,
        roles: server.roles.map((seen) => ({
            role: seen.role,
            health: verdict(seen.lastStatus),
            lastSeenAt: seen.lastCallAt,
            lastStatus: seen.lastStatus
        })),
        tools: server.tools.map((tool) => ({
            name: tool.name,
            count: tool.calls,
            errors: tool.failures
        }))
    }));
}
