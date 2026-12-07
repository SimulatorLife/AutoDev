/**
The `pnpm autodev -- diagnostics` command.

The command answers the same questions the Control API's diagnostics routes
answer, and it reads them from the same engine. In its default online mode
it asks the Control API, because the Runtime holds the live router state
that a separate process cannot see. With `--offline`, `--codex-home` or
`--router-log` -- or when the Control API is not running -- it runs the same
`@simulatorlife/autodev-data/diagnostics` engine directly, so there is one
implementation of the reading and not two.
*/

import {
    CHATGPT_CONVERSATION_LOOKUP_PATH,
    isChatgptConversationLookup,
    parseChatgptConversationReference,
    renderFleetScanReport,
    renderHookDenialsReport,
    renderRecentSessions,
    renderSessionDiagnosticsReport,
    safeAutoDevelopmentSessionId,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_LIMIT,
    SESSION_ITEMS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_LIMIT
} from "@simulatorlife/autodev-core";
import {
    buildSessionDiagnosticsReport,
    hookDenialsResponse,
    listRecentSessionsResponse,
    rolloutRoots,
    scanRecentSessions
} from "@simulatorlife/autodev-data/diagnostics";
import { fetchRouterStatus } from "@simulatorlife/autodev-runtime/cli/router-status-client";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

import { resolveChatgptConversationAlias } from "../mcp/chatgpt-conversation-aliases.ts";

const DEFAULT_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
const LOCAL_CONTROL_API_ACTOR = "autodev-local";
const TRAILING_SLASHES = /\/+$/u;
const DIGITS_ONLY_REGEX = /^\d+$/u;
const DEFAULT_ROUTER_LOG = "codex-model-router.launchd.err.log";
const DEFAULT_RECENT_LIMIT = 10;
const DEFAULT_HOOK_WINDOW_DAYS = 7;
const REQUEST_TIMEOUT_MS = 20_000;

/**
What the command was asked to do.
*/
export interface DiagnosticsCliOptions {
    readonly id: string;
    readonly codexHome: string;
    readonly routerLog: string;
    readonly offline: boolean;
    readonly json: boolean;
    readonly failures: boolean;
    readonly allFailures: boolean;
    readonly efficiency: boolean;
    readonly items: boolean;
    readonly events: boolean;
    readonly recent: number | null;
    readonly scanRecent: number | null;
    readonly hooks: boolean;
    readonly sinceDays: number;
    readonly controlApiUrl: string;
    /**
  Whether the caller pointed the command at its own codex home or log.
  */
    readonly customPaths: boolean;
}

function parsePositiveNumber(raw: string, fallback: number): number {
    const parsed = Number(raw.trim());
    return raw.trim().length > 0 && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultCodexHome(environment: NodeJS.ProcessEnv): string {
    const fromEnvironment = environment.CODEX_HOME?.trim();
    if (fromEnvironment) return fromEnvironment;
    const home = environment.HOME?.trim();
    return home ? `${home}/.codex` : ".codex";
}

/**
Read the command's arguments.

Returns null when the arguments name nothing to read, which is the one
case the command cannot act on.
*/
export function parseDiagnosticsArguments(argv: readonly string[], environment: NodeJS.ProcessEnv = process.env): DiagnosticsCliOptions | null {
    const codexHomeDefault = defaultCodexHome(environment);
    let id = "";
    let codexHome = codexHomeDefault;
    let routerLog = "";
    let sinceDays = DEFAULT_HOOK_WINDOW_DAYS;
    let recent: number | null = null;
    let scanRecent: number | null = null;
    let isOffline = false;
    let isJson = false;
    let isFailures = false;
    let isAllFailures = false;
    let isEfficiency = false;
    let isItems = false;
    let isEvents = false;
    let isHooks = false;
    let controlApiUrl = environment.AUTODEV_CONTROL_API_BASE_URL?.trim() || DEFAULT_CONTROL_API_BASE_URL;
    let isCustomPaths = false;

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]!;
        switch (argument) {
            case "--items": {
                isItems = true;
                break;
            }
            case "--events": {
                isEvents = true;
                break;
            }
            case "--failures": {
                isFailures = true;
                break;
            }
            case "--all-failures": {
                isAllFailures = true;
                break;
            }
            case "--efficiency": {
                isEfficiency = true;
                break;
            }
            case "--json": {
                isJson = true;
                break;
            }
            case "--offline": {
                isOffline = true;
                break;
            }
            case "--hooks": {
                isHooks = true;
                break;
            }
            case "--since": {
                sinceDays = parsePositiveNumber(argv[++index] ?? "", DEFAULT_HOOK_WINDOW_DAYS);
                break;
            }
            case "--codex-home": {
                codexHome = argv[++index] ?? codexHome;
                isCustomPaths = true;
                break;
            }
            case "--router-log": {
                routerLog = argv[++index] ?? "";
                isCustomPaths = true;
                break;
            }
            case "--control-api-url": {
                controlApiUrl = argv[++index] ?? controlApiUrl;
                break;
            }
            case "--recent": {
                recent = DIGITS_ONLY_REGEX.test(argv[index + 1] ?? "") ? Number(argv[++index]) : DEFAULT_RECENT_LIMIT;
                break;
            }
            case "--scan-recent": {
                scanRecent = DIGITS_ONLY_REGEX.test(argv[index + 1] ?? "") ? Number(argv[++index]) : DEFAULT_RECENT_LIMIT;
                break;
            }
            default: {
                if (!argument.startsWith("--")) id = argument;
                break;
            }
        }
    }
    if (!id && recent === null && scanRecent === null && !isHooks) return null;
    return {
        id,
        codexHome,
        routerLog: routerLog || `${codexHome}/run/${DEFAULT_ROUTER_LOG}`,
        offline: isOffline,
        json: isJson,
        failures: isFailures || isAllFailures,
        allFailures: isAllFailures,
        efficiency: isEfficiency,
        items: isItems,
        events: isEvents,
        recent,
        scanRecent,
        hooks: isHooks,
        sinceDays,
        controlApiUrl: controlApiUrl.replace(TRAILING_SLASHES, ""),
        customPaths: isCustomPaths
    };
}

function usage(): void {
    writeErrorLine(
        [
            "usage: autodev diagnostics <session-or-thread-id> [--items] [--events] [--failures] [--all-failures] [--efficiency] [--json] [--codex-home DIR] [--router-log FILE] [--offline]",
            "       autodev diagnostics --recent [N] [--json] [--codex-home DIR]",
            "       autodev diagnostics --scan-recent [N] [--json] [--codex-home DIR] [--router-log FILE]",
            "       autodev diagnostics --hooks [--since DAYS] [--json] [--codex-home DIR]"
        ].join("\n")
    );
}

/**
Whether the command must run the engine itself rather than ask the API.

A caller that pointed the command at its own codex home or its own router
log is asking about that machine, not about the running Runtime, so the API
would answer a different question.
*/
function requiresLocalEngine(options: DiagnosticsCliOptions): boolean {
    return options.offline || options.customPaths;
}

async function readControlApi(options: DiagnosticsCliOptions, path: string): Promise<string | null> {
    const token = readRuntimeSecret("AUTODEV_CONTROL_API_TOKEN");
    if (!token) return null;
    try {
        const response = await fetch(`${options.controlApiUrl}${path}`, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
                Accept: "text/plain, application/json"
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!response.ok) return null;
        return await response.text();
    } catch {
        return null;
    }
}

function controlApiQueryPath(options: DiagnosticsCliOptions): string | null {
    const format = options.json ? "json" : "text";
    if (options.hooks) {
        return `/control/diagnostics/hooks?sinceDays=${options.sinceDays}&format=${format}`;
    }
    if (options.scanRecent !== null) {
        return `/control/diagnostics/sessions/scan?limit=${options.scanRecent}&format=${format}`;
    }
    if (options.recent !== null) {
        return `/control/diagnostics/sessions/recent?limit=${options.recent}&format=${format}`;
    }
    if (!options.id) return null;
    const parameters = new URLSearchParams({
        format,
        includeEfficiency: options.efficiency ? "1" : "0",
        includeFailures: options.failures ? "1" : "0",
        allFailures: options.allFailures ? "1" : "0",
        includeItems: options.items ? "1" : "0",
        includeEvents: options.events ? "1" : "0",
        eventsLimit: String(SESSION_EVENTS_PAGE_DEFAULT),
        eventsOffset: "0",
        itemsLimit: String(SESSION_ITEMS_PAGE_DEFAULT),
        itemsOffset: "0",
        offline: options.offline ? "1" : "0"
    });
    return `/control/diagnostics/sessions/${encodeURIComponent(options.id)}?${parameters.toString()}`;
}

async function runLocalEngine(options: DiagnosticsCliOptions): Promise<string> {
    if (options.hooks) {
        const body = hookDenialsResponse(options.codexHome, options.sinceDays);
        return options.json ? JSON.stringify(body, null, 2) : renderHookDenialsReport(body.summary);
    }
    if (options.scanRecent !== null) {
        const body = scanRecentSessions({
            codexHome: options.codexHome,
            routerLog: options.routerLog,
            limit: options.scanRecent
        });
        return options.json ? JSON.stringify(body, null, 2) : renderFleetScanReport(body);
    }
    if (options.recent !== null) {
        const body = listRecentSessionsResponse(rolloutRoots(options.codexHome), options.recent, options.routerLog, options.codexHome);
        return options.json ? JSON.stringify(body, null, 2) : renderRecentSessions(body);
    }
    const report = await buildSessionDiagnosticsReport({
        id: options.id,
        codexHome: options.codexHome,
        routerLog: options.routerLog,
        offline: options.offline,
        includeEfficiency: options.efficiency,
        includeEvents: options.events,
        eventsLimit: SESSION_EVENTS_PAGE_LIMIT,
        eventsOffset: 0,
        includeItems: options.items,
        itemsLimit: SESSION_ITEMS_PAGE_LIMIT,
        itemsOffset: 0,
        // The Runtime owns the router, so the CLI reads its status and hands it
        // to the engine rather than the engine reaching for it.
        routerStatus: () => fetchRouterStatus().catch(() => null)
    });
    return options.json
        ? JSON.stringify(report, null, 2)
        : renderSessionDiagnosticsReport(report, {
              failures: options.failures,
              allFailures: options.allFailures,
              efficiency: options.efficiency,
              items: options.items,
              events: options.events
          });
}

async function readControlApiChatgptLookup(options: DiagnosticsCliOptions, uuid: string) {
    const token = readRuntimeSecret("AUTODEV_CONTROL_API_TOKEN");
    if (!token) return null;
    try {
        const response = await fetch(`${options.controlApiUrl}${CHATGPT_CONVERSATION_LOOKUP_PATH}?conversationId=${encodeURIComponent(uuid)}`, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
                Accept: "application/json"
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (response.status === 503) return { status: "unavailable" as const };
        if (!response.ok) return null;
        const parsed: unknown = await response.json();
        return isChatgptConversationLookup(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

async function resolveDiagnosticsTargetId(
    options: DiagnosticsCliOptions
): Promise<{ readonly ok: true; readonly id: string } | { readonly ok: false; readonly exitCode: number; readonly message: string }> {
    const rawId = options.id.trim();
    const reference = parseChatgptConversationReference(rawId);
    if (reference?.kind === "rejected") {
        return {
            ok: false,
            exitCode: 2,
            message:
                reference.reason === "foreign-url"
                    ? "autodev diagnostics: URL is not a canonical https://chatgpt.com/c/<uuid> conversation link."
                    : "autodev diagnostics: URL is not a valid ChatGPT conversation URL (https://chatgpt.com/c/<uuid>)."
        };
    }
    const directId = safeAutoDevelopmentSessionId(rawId);
    if (directId === null && reference?.kind !== "conversation") {
        return { ok: false, exitCode: 2, message: "autodev diagnostics: not a valid session identity." };
    }
    if (directId !== null && reference?.kind !== "conversation") {
        return { ok: true, id: directId };
    }
    // Preserve exact observed internal session ID precedence for bare UUIDs.
    if (directId !== null) {
        const exactReport = await buildSessionDiagnosticsReport({
            id: directId,
            codexHome: options.codexHome,
            routerLog: options.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 1,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 1,
            itemsOffset: 0
        });
        if (exactReport.found) return { ok: true, id: directId };
    }
    const uuid = reference!.uuid;
    let lookup = requiresLocalEngine(options) ? null : await readControlApiChatgptLookup(options, uuid);
    if (lookup === null) {
        try {
            lookup = resolveChatgptConversationAlias(options.codexHome, uuid);
        } catch {
            lookup = { status: "unavailable" };
        }
    }
    if (lookup.status === "resolved") return { ok: true, id: lookup.sessionId };
    if (lookup.status === "conflict") {
        return {
            ok: false,
            exitCode: 1,
            message: `autodev diagnostics: conflicting verified ChatGPT conversation mappings match ${uuid}.`
        };
    }
    if (lookup.status === "unavailable") {
        return {
            ok: false,
            exitCode: 1,
            message: "autodev diagnostics: verified ChatGPT conversation alias history is unreadable or unavailable."
        };
    }
    return {
        ok: false,
        exitCode: 1,
        message: `autodev diagnostics: no verified ChatGPT conversation mapping matches ${uuid}. Run 'pnpm autodev -- gateway conversations verify --conversation ${uuid}' to verify its read-only diagnostics identity.`
    };
}

/**
Run the diagnostics command.

Returns the process exit code.
*/
export async function runDiagnosticsCommand(argv: readonly string[]): Promise<number> {
    const options = parseDiagnosticsArguments(argv);
    if (!options) {
        usage();
        return 2;
    }
    let effectiveOptions = options;
    if (options.id) {
        const resolved = await resolveDiagnosticsTargetId(options);
        if (!resolved.ok) {
            writeErrorLine(resolved.message);
            return resolved.exitCode;
        }
        effectiveOptions = { ...options, id: resolved.id };
    }
    if (!requiresLocalEngine(effectiveOptions)) {
        const path = controlApiQueryPath(effectiveOptions);
        if (path) {
            const answer = await readControlApi(effectiveOptions, path);
            if (answer !== null) {
                writeLine(answer);
                return 0;
            }
        }
    }
    writeLine(await runLocalEngine(effectiveOptions));
    return 0;
}
