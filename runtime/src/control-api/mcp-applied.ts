import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
    buildReconciliationView,
    CONTROL_API_MCP_APPLIED_SCHEMA_ID,
    type ControlApiMcpAppliedResponse,
    type ControlApiMcpAppliedServer,
    type ControlApiMcpDeclaredServer,
    type ReconciliationEvidence,
    type ReconciliationView
} from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";

import { compareStrings } from "../shared/sorting.ts";

const MCP_APPLIED_COLLATOR = new Intl.Collator();

/**
The target whose MCP configuration the applied catalogue holds.

The bridge catalogue is rendered from the Codex target's projection, so it
carries that target's launch configuration rather than a merge of every
target's.
*/
export const MCP_APPLIED_TARGET = "codexcli";

/**
The applied MCP configuration the Runtime published, in the shape the
contract publishes.
*/
interface McpLaunchEntry {
    readonly name: string;
    readonly command: string | null;
    readonly args: readonly string[];
    readonly cwd: string | null;
    readonly url: string | null;
    readonly bearerTokenEnvVar: string | null;
    readonly httpHeaders: Readonly<Record<string, string>>;
}

/**
The digest of one side of the MCP configuration.

Both sides are serialized through this one function, so the two digests are
comparable: the desired side is the canonical declaration's launch
configuration and the observed side is the applied projection's, and a
difference in any launch key changes the digest.
*/
function mcpLaunchGeneration(entries: readonly McpLaunchEntry[]): string {
    const serialized = JSON.stringify(
        entries.map((entry) => ({
            name: entry.name,
            command: entry.command,
            args: entry.args,
            cwd: entry.cwd,
            url: entry.url,
            bearerTokenEnvVar: entry.bearerTokenEnvVar,
            httpHeaders: Object.fromEntries(Object.entries(entry.httpHeaders).sort(([left], [right]) => compareStrings(left, right)))
        }))
    );
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The message a read failure carries when it has no better one.

One spelling of it, so a failure that cannot say more reads the same way
wherever it happened.
*/
export const UNKNOWN_READ_ERROR = "unknown error";

/**
Whether a value is a plain object rather than an array or null.

The applied catalogue is untrusted input: it is a file on disk that
anything can write, and every field the reconciliation reads comes out of
it.
*/
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
A launch key's value, or `null` when the key is absent or is not a string.

The applied catalogue is untrusted input, so a key that is present but is
not the type the configuration uses is treated as absent rather than
guessed at.
*/
function launchString(candidate: unknown): string | null {
    return typeof candidate === "string" ? candidate : null;
}

/**
The launch configuration of one applied catalogue entry.

A catalogue entry that is not an object, or whose launch keys are not the
types the configuration uses, is refused rather than guessed at: a half-read
entry would compare as a difference the operator cannot act on.
*/
function mcpAppliedEntry(name: string, value: unknown): McpLaunchEntry | null {
    if (!isPlainRecord(value)) return null;
    const arguments_ = value.args;
    if (arguments_ !== undefined && (!Array.isArray(arguments_) || arguments_.some((argument) => typeof argument !== "string"))) return null;
    const headers = value.http_headers;
    if (headers !== undefined && (!isPlainRecord(headers) || Object.values(headers).some((entry) => typeof entry !== "string"))) return null;
    return {
        name,
        command: launchString(value.command),
        args: (arguments_ as string[] | undefined) ?? [],
        cwd: launchString(value.cwd),
        url: launchString(value.url),
        bearerTokenEnvVar: launchString(value.bearer_token_env_var),
        httpHeaders: (headers as Record<string, string> | undefined) ?? {}
    };
}

/**
The MCP launch configuration the Runtime published.

Read from the bridge catalogue the installer renders from the canonical
declaration's projection. A catalogue that is not there means the Runtime
has published no MCP configuration, which is a finding and not a failure;
a catalogue that cannot be read is a failure and is reported as one.
*/
function readAppliedMcpCatalogue(codexHome: string): {
    readonly available: boolean;
    readonly servers: readonly McpLaunchEntry[];
    readonly observedAt: string | null;
    readonly error: string | null;
} {
    const cataloguePath = path.join(codexHome, "provider-runtime", "mcp-servers.json");
    if (!existsSync(cataloguePath))
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: null
        };
    let content: string;
    try {
        content = readFileSync(cataloguePath, "utf8");
    } catch {
        // Fixed diagnostics only: exception text can quote catalogue content,
        // which holds raw header credentials.
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue could not be read."
        };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue is not valid JSON."
        };
    }
    if (!isPlainRecord(parsed)) {
        return {
            available: false,
            servers: [],
            observedAt: null,
            error: "The applied MCP catalogue is not an object."
        };
    }
    const servers: McpLaunchEntry[] = [];
    for (const name of Object.keys(parsed).sort(MCP_APPLIED_COLLATOR.compare)) {
        const entry = mcpAppliedEntry(name, parsed[name]);
        if (entry === null) {
            return {
                available: false,
                servers: [],
                observedAt: null,
                error: `The applied MCP catalogue entry "${name}" is not a usable launch configuration.`
            };
        }
        servers.push(entry);
    }
    let observedAt: string | null = null;
    try {
        observedAt = statSync(cataloguePath).mtime.toISOString();
    } catch {
        // The catalogue was read; the moment it was written is a nicety, and its
        // absence does not change what the configuration is.
    }
    return { available: true, servers, observedAt, error: null };
}

/**
The MCP configuration the Runtime applied, against the canonical
declaration.

The two sides are compared through the shared reconciliation contract: the
desired generation is the declaration's launch configuration and the
observed generation is the applied projection's. A Control API with no
applied catalogue has not observed anything, and says so rather than
reporting a converged empty configuration.
*/
export function mcpAppliedState(
    repositoryRoot: string,
    codexHome: string
): {
    readonly available: boolean;
    readonly declaredServers: readonly McpLaunchEntry[];
    readonly servers: readonly McpLaunchEntry[];
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly reconciliation: ReconciliationView;
} {
    const declaration = new RuleSyncRepository(repositoryRoot).loadMcpLaunchState(MCP_APPLIED_TARGET);
    const applied = readAppliedMcpCatalogue(codexHome);
    const declaredServers: McpLaunchEntry[] = declaration.servers.map((server) => ({
        name: server.name,
        command: server.command ?? null,
        args: server.args ?? [],
        cwd: server.cwd ?? null,
        url: server.url ?? null,
        bearerTokenEnvVar: server.bearerTokenEnvVar ?? null,
        httpHeaders: server.httpHeaders ?? {}
    }));
    const desiredGeneration = declaration.valid === true && declaredServers.length > 0 ? mcpLaunchGeneration(declaredServers) : null;
    const observedGeneration = applied.available && applied.servers.length > 0 ? mcpLaunchGeneration(applied.servers) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        // No Control API operation applies an MCP configuration, so there is no
        // apply to date. The observation is the applied catalogue's own moment.
        lastApplyAt: null,
        lastObservationAt: applied.observedAt,
        lastError: applied.error
    };
    return {
        available: applied.available,
        declaredServers,
        servers: applied.servers,
        desiredGeneration,
        observedGeneration,
        reconciliation: buildReconciliationView({
            evidence,
            history: [],
            hasObservation: applied.available
        })
    };
}

/**
The public shape of one launch configuration: the header names, never the
values, which are credentials the browser must not see.
*/
export function publicMcpLaunch(entry: McpLaunchEntry): ControlApiMcpDeclaredServer & ControlApiMcpAppliedServer {
    const { httpHeaders, ...launch } = entry;
    return {
        ...launch,
        httpHeaderNames: Object.keys(httpHeaders).sort(compareStrings)
    };
}

export function mcpAppliedView(repositoryRoot: string, codexHome: string): ControlApiMcpAppliedResponse {
    const state = mcpAppliedState(repositoryRoot, codexHome);
    return {
        schema: CONTROL_API_MCP_APPLIED_SCHEMA_ID,
        source: path.join(codexHome, "provider-runtime", "mcp-servers.json"),
        declarationSource: ".rulesync/mcp.jsonc",
        target: MCP_APPLIED_TARGET,
        available: state.available,
        declaredServers: state.declaredServers.map(publicMcpLaunch),
        servers: state.servers.map(publicMcpLaunch),
        reconciliation: state.reconciliation
    };
}
