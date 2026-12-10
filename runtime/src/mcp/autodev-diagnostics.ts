import {
    sessionDiagnosticsReportSchema,
    sessionFleetScanResponseSchema,
    sessionHookDenialsResponseSchema,
    sessionRecentListResponseSchema
} from "@simulatorlife/autodev-core";

import { readRuntimeSecret } from "../shared/runtime-secrets.ts";

const CONTROL_API_PATH = "/control/diagnostics";
const DEFAULT_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
const LOCAL_CONTROL_API_ACTOR = "autodev-local";
const REQUEST_TIMEOUT_MS = 20_000;

export type AutoDevelopmentDiagnosticsQuery =
    | {
          readonly kind: "session";
          readonly sessionId: string;
          readonly includeEfficiency?: boolean;
          readonly includeFailures?: boolean;
          readonly allFailures?: boolean;
          readonly includeItems?: boolean;
          readonly includeEvents?: boolean;
      }
    | { readonly kind: "recent"; readonly limit: number }
    | { readonly kind: "scan"; readonly limit: number }
    | { readonly kind: "hooks"; readonly sinceDays: number };

export interface AutoDevelopmentDiagnosticsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly fetcher?: typeof fetch;
}

function controlApiBaseUrl(environment: NodeJS.ProcessEnv): URL {
    const configured = environment.AUTODEV_CONTROL_API_BASE_URL?.trim() || DEFAULT_CONTROL_API_BASE_URL;
    let url: URL;
    try {
        url = new URL(configured);
    } catch (error) {
        throw new Error("The AutoDev Control API base URL is invalid.", { cause: error });
    }
    const hostname = url.hostname.replaceAll(/^\[|\]$/gu, "").toLowerCase();
    if (
        !["http:", "https:"].includes(url.protocol) ||
        !["127.0.0.1", "::1", "localhost"].includes(hostname) ||
        url.username ||
        url.password ||
        (url.pathname !== "/" && url.pathname !== "")
    ) {
        throw new Error("The AutoDev diagnostics client accepts only a loopback Control API URL.");
    }
    return url;
}

function diagnosticsPath(query: AutoDevelopmentDiagnosticsQuery): string {
    switch (query.kind) {
        case "session": {
            const parameters = new URLSearchParams({
                format: "json",
                includeEfficiency: query.includeEfficiency ? "1" : "0",
                includeFailures: query.includeFailures || query.allFailures ? "1" : "0",
                allFailures: query.allFailures ? "1" : "0",
                includeItems: query.includeItems ? "1" : "0",
                includeEvents: query.includeEvents ? "1" : "0"
            });
            return `${CONTROL_API_PATH}/sessions/${encodeURIComponent(query.sessionId)}?${parameters.toString()}`;
        }
        case "recent": {
            const parameters = new URLSearchParams({ format: "json", limit: String(query.limit) });
            return `${CONTROL_API_PATH}/sessions/recent?${parameters.toString()}`;
        }
        case "scan": {
            const parameters = new URLSearchParams({ format: "json", limit: String(query.limit) });
            return `${CONTROL_API_PATH}/sessions/scan?${parameters.toString()}`;
        }
        case "hooks": {
            const parameters = new URLSearchParams({ format: "json", sinceDays: String(query.sinceDays) });
            return `${CONTROL_API_PATH}/hooks?${parameters.toString()}`;
        }
        default: {
            throw new Error("Unsupported AutoDev diagnostics query.");
        }
    }
}

async function requestJson(url: URL, token: string, fetcher: typeof fetch): Promise<unknown> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
                Accept: "application/json"
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        throw new Error("The AutoDev diagnostics API could not be reached.", { cause: error });
    }
    if (!response.ok) {
        throw new Error(`The AutoDev diagnostics API rejected the request (HTTP ${response.status}).`);
    }
    try {
        return await response.json();
    } catch (error) {
        throw new Error("The AutoDev diagnostics API returned invalid JSON.", { cause: error });
    }
}

/**
Read a report from the same authenticated Control API used by the Runtime CLI
and Console. This module owns no diagnostics parsing or report construction.
*/
export async function readAutoDevelopmentDiagnostics(
    query: AutoDevelopmentDiagnosticsQuery,
    { environment = process.env, fetcher = fetch }: AutoDevelopmentDiagnosticsOptions = {}
): Promise<unknown> {
    const token = readRuntimeSecret("AUTODEV_CONTROL_API_TOKEN", environment);
    if (!token) throw new Error("AutoDev Control API credentials are unavailable to this Runtime.");
    const base = controlApiBaseUrl(environment);
    const url = new URL(diagnosticsPath(query), base);
    const result = await requestJson(url, token, fetcher);

    switch (query.kind) {
        case "session": {
            const parsed = sessionDiagnosticsReportSchema.safeParse(result);
            if (!parsed.success) throw new Error("The AutoDev diagnostics API returned an invalid session report.");
            return parsed.data;
        }
        case "recent": {
            const parsed = sessionRecentListResponseSchema.safeParse(result);
            if (!parsed.success) throw new Error("The AutoDev diagnostics API returned an invalid recent-session report.");
            return parsed.data;
        }
        case "scan": {
            const parsed = sessionFleetScanResponseSchema.safeParse(result);
            if (!parsed.success) throw new Error("The AutoDev diagnostics API returned an invalid fleet report.");
            return parsed.data;
        }
        case "hooks": {
            const parsed = sessionHookDenialsResponseSchema.safeParse(result);
            if (!parsed.success) throw new Error("The AutoDev diagnostics API returned an invalid hook-denial report.");
            return parsed.data;
        }
        default: {
            throw new Error("Unsupported AutoDev diagnostics query.");
        }
    }
}
