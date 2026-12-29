/**
A short-lived observation of the local OpenCLI transport, not a model
entitlement, provider quota, or reservation. The browser owner is the
authority for its health; never contact a site or start a browser here.
*/
import { isRecord } from "@simulatorlife/autodev-core";
import { OPENCLI_PROVIDERS, type OpencliProvider } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import type { ProviderRoute } from "./routing.ts";

const MAX_OBSERVATION_AGE_MS = 3000;
const HEALTH_DEADLINE_MS = 2000;
const HEALTH_RESPONSE_MAX_BYTES = 64 * 1024;
const OPENCLI_ROUTE_NAMES: ReadonlySet<string> = new Set<OpencliProvider>(OPENCLI_PROVIDERS);
const LOCAL_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

interface HealthObservation {
    readonly detail: string | null;
    readonly observedAt: number;
}

function localOpencliHealthUrl(route: ProviderRoute): string | null {
    try {
        const url = new URL(route.healthUrl ?? "");
        if (
            url.protocol !== "http:" ||
            !LOCAL_HOSTS.has(url.hostname) ||
            url.username ||
            url.password ||
            !["/health", "/health/liveliness"].includes(url.pathname)
        )
            return null;
        // These are two provider names on one browser transport. The local
        // health handler does not select a site on its provider query.
        if (url.hostname === "localhost") url.hostname = "127.0.0.1";
        url.searchParams.delete("provider");
        url.hash = "";
        return url.href;
    } catch {
        return null;
    }
}

async function observeHealth(url: string, fetchHealth: typeof fetch): Promise<string | null> {
    try {
        const healthSignal = AbortSignal.timeout(HEALTH_DEADLINE_MS);
        const response = await fetchHealth(url, { redirect: "error", signal: healthSignal });
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: HEALTH_RESPONSE_MAX_BYTES,
            signal: healthSignal,
            label: "OpenCLI health response"
        });
        const body: unknown = bodyRead.kind === "ok" ? bodyRead.data : null;
        if (isRecord(body) && body.provider === "opencli") {
            if (response.ok && body.status === "ok") return null;
            if (response.status === 503 && body.status === "unhealthy" && typeof body.error === "string") {
                return body.error.slice(0, 512) || "OpenCLI browser transport unavailable.";
            }
        }
        return `OpenCLI transport readiness unverified (HTTP ${response.status}).`;
    } catch {
        return "OpenCLI transport readiness unverified (local health endpoint unavailable).";
    }
}

/**
Each policy owner observes the same local health endpoint before its
async read/admission boundary. Concurrent reads coalesce; an observation
cannot stand indefinitely for a recovered or disconnected bridge. No
cooldown, quota, or account state is changed by the read.
*/
export class ManagedTransportReadiness {
    private readonly observations = new Map<string, HealthObservation>();
    private readonly inFlight = new Map<string, Promise<void>>();

    private readonly fetchHealth: typeof fetch;
    private readonly now: () => number;

    constructor(fetchHealth: typeof fetch = fetch, now: () => number = Date.now) {
        this.fetchHealth = fetchHealth;
        this.now = now;
    }

    private async observeEndpoint(url: string): Promise<void> {
        try {
            const detail = await observeHealth(url, this.fetchHealth);
            this.observations.set(url, { detail, observedAt: this.now() });
        } finally {
            this.inFlight.delete(url);
        }
    }

    private async refreshEndpoint(url: string): Promise<void> {
        const observed = this.observations.get(url);
        if (observed && this.now() - observed.observedAt < MAX_OBSERVATION_AGE_MS) return;
        let pending = this.inFlight.get(url);
        if (!pending) {
            pending = this.observeEndpoint(url);
            this.inFlight.set(url, pending);
        }
        await pending;
    }

    async refresh(routes: readonly ProviderRoute[]): Promise<void> {
        const endpoints = new Set<string>();
        for (const route of routes) {
            if (!OPENCLI_ROUTE_NAMES.has(route.provider)) continue;
            const url = localOpencliHealthUrl(route);
            if (url !== null) endpoints.add(url);
        }
        await Promise.all(Array.from(endpoints, (url) => this.refreshEndpoint(url)));
    }

    blocker(route: ProviderRoute, requiresFresh = false): string | null {
        if (!OPENCLI_ROUTE_NAMES.has(route.provider)) return null;
        const url = localOpencliHealthUrl(route);
        if (url === null) return "OpenCLI transport has no verified local health endpoint.";
        const observed = this.observations.get(url);
        // Synchronous pin-reuse and policy projections may consult an expired
        // observation; they do not admit work. The async admission and
        // advisory boundaries refresh before using this predicate.
        if (observed && this.now() - observed.observedAt < MAX_OBSERVATION_AGE_MS) return observed.detail;
        return requiresFresh ? "OpenCLI transport readiness unverified (no recent local observation)." : null;
    }
}
