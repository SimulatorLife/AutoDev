/**
The client surface a session was started from -- the Codex desktop app, the
interactive Codex CLI, `codex exec`, the Codex VS Code extension, Claude Code,
GitHub Copilot CLI, MiniMax Code, Antigravity (its app, CLI or IDE) or ChatGPT.

Codex names its own client in the `originator` it sends with every model
request (the `originator` header, and the first token of its `User-Agent`)
and records the same value in each rollout's `session_meta`. This module is
the single owner of turning that observed value into the bounded
`ClientSurface` vocabulary that router events, OTel spans and metrics
(`autodev.client.surface`), the session diagnostics contract and the Console
all speak.

A client that is not Codex is named by the surface that owns it: a host's own
lifecycle hook declares the client it runs for, and a session AutoDev
publishes for a client carries that client's namespace in its coordinator
session id. A value that was observed but is not recognised is `other`, never
guessed into a known surface; a session that carried no originator has no
surface (`null`), which is distinct from `other`.
*/

import { sha256Hex } from "../shared/sha256.ts";

/**
Every client surface AutoDev distinguishes, in display order.
*/
export const CLIENT_SURFACES = [
    "codex_desktop",
    "codex_cli",
    "codex_exec",
    "codex_vscode",
    "claude_code",
    "copilot_cli",
    "minimax_code",
    "antigravity_app",
    "antigravity_cli",
    "antigravity_ide",
    "chatgpt",
    "other"
] as const;

/**
A bounded, metric-safe client surface.
*/
export type ClientSurface = (typeof CLIENT_SURFACES)[number];

/**
Where a client version came from.

Every source is a host's own report of itself. A provider CLI, an ACP
adapter, an executor or a locally installed build is never a source: those
name a different program than the client that opened the session.
*/
export const CLIENT_VERSION_SOURCES = ["codex_session_meta", "http_user_agent"] as const;
export type ClientVersionSource = (typeof CLIENT_VERSION_SOURCES)[number];

/**
The exact version a client reported about itself, with the evidence it came
from. Distinct from the engine build a rollout or transcript records: that
is the agent engine's build, not the app, IDE or terminal client that
originated the session.
*/
export interface ObservedClientVersion {
    readonly version: string;
    readonly source: ClientVersionSource;
}

/**
A client version as it is persisted in an origin record.

The `surface` is the client surface that reported the build. A record
written before a pin carried the surface that reported its version has
none, and a version with no surface is evidence for no surface at all.
*/
export interface PersistedClientVersion extends ObservedClientVersion {
    readonly surface?: ClientSurface | undefined;
}

/**
A client version published with the surface that reported it.
*/
export interface PublishedClientVersion extends ObservedClientVersion {
    readonly surface: ClientSurface;
}

/**
The persisted client version an origin record carries, when the surface that
reported it is the session's own effective client surface.

A pin's own surface and the surface that reported the build it keeps are two
different facts: a pin can pair one client's build with another client's
surface, and the pair only speaks for a client when both name the same one.
A persisted version is therefore evidence for a session only when the
surface recorded beside it is that session's effective surface.
*/
export function persistedClientVersionForSurface(
    version: PersistedClientVersion | undefined | null,
    surface: ClientSurface | null
): ObservedClientVersion | undefined {
    return version && surface !== null && version.surface === surface ? { version: version.version, source: version.source } : undefined;
}

const VERSION_NUMBER_PATTERN = /^[0-9]{1,9}$/u;
const VERSION_IDENTIFIER_PATTERN = /^[0-9A-Za-z.-]{1,32}$/u;
const VERSION_DELIMITER_PATTERN = /[\t (]/u;

/**
A bounded product version that is safe to carry in session diagnostics.
*/
export function isClientVersion(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 64) return false;
    const buildAt = value.indexOf("+");
    const build = buildAt === -1 ? null : value.slice(buildAt + 1);
    const withoutBuild = buildAt === -1 ? value : value.slice(0, buildAt);
    const prereleaseAt = withoutBuild.indexOf("-");
    const prerelease = prereleaseAt === -1 ? null : withoutBuild.slice(prereleaseAt + 1);
    const numbers = (prereleaseAt === -1 ? withoutBuild : withoutBuild.slice(0, prereleaseAt)).split(".");
    return (
        numbers.length <= 4 &&
        numbers.every((part) => VERSION_NUMBER_PATTERN.test(part)) &&
        (prerelease === null || VERSION_IDENTIFIER_PATTERN.test(prerelease)) &&
        (build === null || VERSION_IDENTIFIER_PATTERN.test(build))
    );
}

/**
The host-native clients whose lifecycle hooks or authenticated gateway
observations report sessions outside managed Runtime turns. Shared by the
Runtime's intake schema and Data's evidence reader.
*/
export const CODEX_NATIVE_SESSION_CLIENTS = ["codex_desktop", "codex_cli", "codex_exec", "codex_vscode"] as const;
export type CodexNativeSessionClient = (typeof CODEX_NATIVE_SESSION_CLIENTS)[number];

export function isCodexNativeSessionClient(value: unknown): value is CodexNativeSessionClient {
    return (CODEX_NATIVE_SESSION_CLIENTS as readonly unknown[]).includes(value);
}

const CODEX_NATIVE_THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/**
Codex's native root rollout identifiers are UUIDv7. Shape alone establishes no identity.
*/
export function isCodexNativeThreadId(value: unknown): value is string {
    return typeof value === "string" && CODEX_NATIVE_THREAD_ID_PATTERN.test(value);
}

/**
Antigravity's three hosts. They share one hook contract, so everything but the
name of the host is the same for them.
*/
export const ANTIGRAVITY_SESSION_CLIENTS = ["antigravity_app", "antigravity_cli", "antigravity_ide"] as const satisfies readonly ClientSurface[];
export type AntigravitySessionClient = (typeof ANTIGRAVITY_SESSION_CLIENTS)[number];

export function isAntigravitySessionClient(value: unknown): value is AntigravitySessionClient {
    return (ANTIGRAVITY_SESSION_CLIENTS as readonly unknown[]).includes(value);
}

export const NATIVE_SESSION_CLIENTS = [
    ...CODEX_NATIVE_SESSION_CLIENTS,
    "claude_code",
    "copilot_cli",
    "minimax_code",
    ...ANTIGRAVITY_SESSION_CLIENTS,
    "chatgpt"
] as const satisfies readonly ClientSurface[];

/**
A client surface that reports native session lifecycle observations.
*/
export type NativeSessionClient = (typeof NATIVE_SESSION_CLIENTS)[number];

/**
Provider attribution for ChatGPT work observed at the plugin gateway.
*/
export const CHATGPT_OBSERVED_PROVIDER = "opencli-chatgpt";

/**
The namespace a host-native session's internal identity carries.
*/
export const NATIVE_SESSION_ID_PREFIX = "native:";

/**
A host-native session's internal identity, split into the client that owns
the session and the host's own session id.
*/
export interface NativeSessionIdentity {
    readonly client: NativeSessionClient;
    readonly hostSessionId: string;
}

/**
Read a `native:<client>:<hostSessionId>` identity.

A host-native session has two names. The host's own application shows the
operator its own session id (`mvs_...` for MiniMax Code, a UUID for Claude
Code, an anonymized digest for ChatGPT), and AutoDev records the session
under an identity namespaced by the client that owns it, so two clients
that happen to agree on a host id stay two different sessions. Returns
`null` for anything that is not such an identity.
*/
export function parseNativeSessionIdentity(value: string): NativeSessionIdentity | null {
    if (!value.startsWith(NATIVE_SESSION_ID_PREFIX)) return null;
    const rest = value.slice(NATIVE_SESSION_ID_PREFIX.length);
    const separator = rest.indexOf(":");
    if (separator <= 0) return null;
    const client = rest.slice(0, separator);
    if (!isNativeSessionClient(client) || isCodexNativeSessionClient(client)) return null;
    const hostSessionId = rest.slice(separator + 1);
    if (!hostSessionId) return null;
    return { client, hostSessionId };
}

/**
The host's own session id inside a host-native session's identity.
*/
export function nativeSessionHostId(value: string): string | null {
    return parseNativeSessionIdentity(value)?.hostSessionId ?? null;
}

/**
The host-native identity a resolved session id names, when the id the operator
typed is the host's own id for that session.

A host shows its operator one id and AutoDev records the session under a
namespaced identity, so a reader that needs the identity the session was
*recorded under* -- the telemetry store's key, the session's own scope --
reads it here instead of re-deriving the owning client from the shape of the
typed id.

It answers `null` for an id that is already the namespaced identity, for a
session that is not host-native, and for a resolution that named a *different*
session (a delegated child's report names its parent's identity). A caller
therefore never redirects a lookup the engine did not resolve, and never guesses
a client from the id's shape.
*/
export function nativeSessionIdentityForRequestedId(resolvedSessionId: string | null | undefined, requestedId: string): string | null {
    if (typeof resolvedSessionId !== "string") return null;
    const identity = parseNativeSessionIdentity(resolvedSessionId);
    if (identity === null) return null;
    return identity.hostSessionId === requestedId ? resolvedSessionId : null;
}

/**
The existing domain-separated durable identity for the goal store and
admitted execution provenance. The input is the authenticated conversation
key, not a raw browser ID; neither a bare hash nor a guessed alias matches it.
*/
export function chatgptGoalConversationDigest(conversationKey: string): string {
    return sha256Hex(JSON.stringify(["conversation", conversationKey]));
}

const CHATGPT_CONVERSATION_DIGEST_RE = /^[a-f0-9]{24}$/u;

/**
Platform correlation is represented only by its existing 96-bit digest.
*/
export function isChatgptConversationDigest(value: string): boolean {
    return CHATGPT_CONVERSATION_DIGEST_RE.test(value);
}

/**
Identify a gateway-observed session without claiming how the chat opened.
*/
export function isChatgptObservedSessionId(value: string): boolean {
    const identity = parseNativeSessionIdentity(value);
    return identity !== null && identity.client === "chatgpt" && isChatgptConversationDigest(identity.hostSessionId);
}

/**
The markers a host's own hook projection may declare with `--client=<marker>`.

A projection that installs AutoDev's lifecycle hook knows which host it is
projecting for, so the marker is a declaration by the host's owner rather than
a guess made from a model, a provider or a hook payload. MiniMax Code's
projection appends `mcode`, and GitHub Copilot CLI's projection appends
`copilot_cli`. Claude Code is recognised by the launch environment it sets
instead, because its projection is not AutoDev's.
*/
export const NATIVE_SESSION_CLIENT_MARKERS = {
    claude_code: "claude_code",
    copilot_cli: "copilot_cli",
    mcode: "minimax_code"
} as const satisfies Readonly<Record<string, NativeSessionClient>>;

/**
Maps a host's `--client=<marker>` declaration onto the client surface it
names. Returns `null` for an absent or unrecognised marker: an unrecognised
host is not a known surface.
*/
export function nativeSessionClientFromMarker(marker: string | null | undefined): NativeSessionClient | null {
    const normalized = marker?.trim().toLowerCase();
    if (!normalized) return null;
    return Object.hasOwn(NATIVE_SESSION_CLIENT_MARKERS, normalized)
        ? NATIVE_SESSION_CLIENT_MARKERS[normalized as keyof typeof NATIVE_SESSION_CLIENT_MARKERS]
        : null;
}

/**
The lifecycle events a native session observation may carry.
*/
export const NATIVE_SESSION_EVENTS = ["start", "prompt", "stop", "end", "tool_start", "tool_stop"] as const;

/**
How often the gateway re-reports `tool_start` while a native session has a
tool call in flight. A `tool_start` older than a few of these is a call whose
end was not observed, not one still running.
*/
export const NATIVE_TOOL_HEARTBEAT_MS = 15_000;

export interface NativeWorkspaceObservation {
    readonly workspace: string | null;
    readonly workspaceBindingObserved?: true;
}

/**
A verified current binding can explicitly observe unknown identity. Ordinary
lifecycle enrichment cannot replace that fact, including a later bare null
or legacy heartbeat. Only another verified binding snapshot supersedes it.
*/
export function mergeNativeWorkspaceObservation(
    previous: NativeWorkspaceObservation | undefined,
    observed: NativeWorkspaceObservation
): NativeWorkspaceObservation {
    if (observed.workspaceBindingObserved) return { workspace: observed.workspace, workspaceBindingObserved: true };
    if (previous?.workspaceBindingObserved) return { workspace: previous.workspace, workspaceBindingObserved: true };
    return { workspace: observed.workspace ?? previous?.workspace ?? null };
}

/**
Whether a native session's last observation says a tool call is in flight
at `now`: its last event is a `tool_start` recent enough that the gateway's
heartbeat would still be renewing it.
*/
export function isNativeToolCallInFlight(lastEvent: string | null | undefined, lastObservedAt: string, now: number): boolean {
    const observed = Date.parse(lastObservedAt);
    return lastEvent === "tool_start" && Number.isFinite(observed) && now - observed <= 3 * NATIVE_TOOL_HEARTBEAT_MS;
}

/**
A native session lifecycle event.
*/
export type NativeSessionEvent = (typeof NATIVE_SESSION_EVENTS)[number];

/**
Whether `value` names a native session client.
*/
export function isNativeSessionClient(value: unknown): value is NativeSessionClient {
    return (NATIVE_SESSION_CLIENTS as readonly unknown[]).includes(value);
}

/**
Whether `value` names a native session lifecycle event.
*/
export function isNativeSessionEvent(value: unknown): value is NativeSessionEvent {
    return (NATIVE_SESSION_EVENTS as readonly unknown[]).includes(value);
}

/**
The OTel attribute that carries a request's `ClientSurface`.
*/
export const ATTR_AUTODEV_CLIENT_SURFACE = "autodev.client.surface";

const ORIGINATOR_SURFACES: Readonly<Record<string, ClientSurface>> = {
    "codex desktop": "codex_desktop",
    codex_cli_rs: "codex_cli",
    "codex-tui": "codex_cli",
    codex_exec: "codex_exec",
    codex_vscode: "codex_vscode"
};

/**
Maps an observed Codex `originator` to its client surface. Returns `null`
when nothing was observed and `other` for an unrecognised originator.
*/
export function clientSurfaceFromOriginator(originator: string | null | undefined): ClientSurface | null {
    const normalized = originator?.trim().toLowerCase();
    if (!normalized) return null;
    return Object.hasOwn(ORIGINATOR_SURFACES, normalized) ? ORIGINATOR_SURFACES[normalized]! : "other";
}

/**
Maps a request `User-Agent` to its client surface. Codex builds its
`User-Agent` as `<originator>/<version> (...)`, so the product token before
the first `/` is the originator.
*/
export function clientSurfaceFromUserAgent(userAgent: string | null | undefined): ClientSurface | null {
    if (!userAgent) return null;
    const versionSeparator = userAgent.indexOf("/");
    return clientSurfaceFromOriginator(versionSeparator === -1 ? userAgent : userAgent.slice(0, versionSeparator));
}

/**
The label a client version carries for the surface it belongs to. A terminal
client's version is its CLI version; an app's or an extension's is its app
or IDE version; a client AutoDev cannot place reads as a client version.
*/
export type ClientVersionLabel = "CLI version" | "App version" | "IDE version" | "Client version";

const CLI_VERSION_LABEL = "CLI version";
const APP_VERSION_LABEL = "App version";
const IDE_VERSION_LABEL = "IDE version";
const CLIENT_VERSION_LABEL = "Client version";

const CLIENT_VERSION_LABELS: Readonly<Record<ClientSurface, ClientVersionLabel>> = {
    codex_desktop: APP_VERSION_LABEL,
    codex_cli: CLI_VERSION_LABEL,
    codex_exec: CLI_VERSION_LABEL,
    codex_vscode: IDE_VERSION_LABEL,
    claude_code: CLIENT_VERSION_LABEL,
    copilot_cli: CLI_VERSION_LABEL,
    minimax_code: CLIENT_VERSION_LABEL,
    antigravity_app: APP_VERSION_LABEL,
    antigravity_cli: CLI_VERSION_LABEL,
    antigravity_ide: IDE_VERSION_LABEL,
    chatgpt: CLIENT_VERSION_LABEL,
    other: CLIENT_VERSION_LABEL
};

/**
The label a client version carries for the surface it belongs to.
*/
export function clientVersionLabel(surface: ClientSurface | null): ClientVersionLabel {
    return surface === null ? CLIENT_VERSION_LABEL : CLIENT_VERSION_LABELS[surface];
}

/**
The label the evidence a client version came from carries.

A version is only readable beside the evidence it came from: a build the
Codex core recorded in the session metadata it wrote itself, or a build the
peer host reported in the request that opened the session.
*/
export function clientVersionSourceLabel(source: ClientVersionSource): string {
    return source === "codex_session_meta" ? "Codex session metadata" : "client request User-Agent";
}

/**
The clients whose own contract carries a build of themselves.

A Codex-shaped client reports one. The CLI process writes the build it ran
into the session metadata it wrote itself, and the Codex app and its VS Code
extension drive `codex app-server`, whose `initialize` contract carries the
client's `clientInfo.version`, which the app-server presents beside the
client's own identifier. No other client reports a build of itself to
AutoDev.
*/
const CLIENT_VERSION_CHANNEL_SURFACES: ReadonlySet<ClientSurface> = new Set<ClientSurface>([
    "codex_cli",
    "codex_exec",
    "codex_desktop",
    "codex_vscode"
]);

/**
The clients that are the very process that reported the build.

The Codex core writes its own build into the session metadata it writes, so
for the terminal CLI and `codex exec` that build is the client's own. The
Codex app and its VS Code extension embed that core, so the build their
session metadata records is the core's.
*/
const CODEX_PROCESS_CLIENTS: ReadonlySet<ClientSurface> = new Set<ClientSurface>(["codex_cli", "codex_exec"]);

/**
Whether the client reports a build of itself in the evidence AutoDev reads.
*/
export function hasClientVersionChannel(surface: ClientSurface | null): boolean {
    return surface !== null && CLIENT_VERSION_CHANNEL_SURFACES.has(surface);
}

/**
Whether a build a host reported identifies the client itself.

A peer that names itself in its own request reports its own version: the
Codex app-server `initialize` contract carries the client's
`clientInfo.version`, and the app-server presents that build beside the
identifier it was given, so the build beside `Codex Desktop` or
`codex_vscode` is that client's own build.

A build a host recorded about the engine it runs -- the Codex core's
`cli_version` in a rollout -- is the engine's build. It is the client's own
version only when the client is that process.
*/
export function isClientOwnBuild(surface: ClientSurface | null, source: ClientVersionSource): boolean {
    if (surface === null) return false;
    if (source === "http_user_agent") return CLIENT_VERSION_CHANNEL_SURFACES.has(surface);
    return CODEX_PROCESS_CLIENTS.has(surface);
}

/**
The client version a host reported about itself, when the reported build is
the client's own. A build that only identifies an embedded engine, an
adapter or an installed program is not a client version.
*/
export function clientVersionFromReportedBuild(
    surface: ClientSurface | null,
    version: string | null | undefined,
    source: ClientVersionSource
): ObservedClientVersion | null {
    if (!isClientOwnBuild(surface, source) || !isClientVersion(version)) return null;
    return { version, source };
}

/**
The build a client reported beside its own identifier.

A client that drives the Codex core -- the Codex app and its VS Code
extension -- initializes the app-server with its own identity and version.
The app-server's `initialize` handler formats the `clientInfo` it was
given as `user_agent_suffix = format!("{name}; {version}")`, and the
core's `User-Agent` builder appends that suffix as its final
`(<name>; <version>)` group
(`codex-rs/app-server/src/request_processors/initialize_processor.rs`
and `codex-rs/login/src/auth/default_client.rs`). The client's own build
is therefore in that final group, while the build in the leading product
version is the core's own: `Codex Desktop/0.178.0 (Ubuntu 24.4.0; x86_64)
unknown (Codex Desktop; 26.1212.42035)` carries the bundled Codex build
first and the Codex app's own build last.

Only the final group is read, and only when its name is the originator that
produced the product token and resolves to the same client surface: a
matching-looking group elsewhere in the `User-Agent` is not the client's
report.
*/
function reportedClientBuild(userAgent: string, product: string, surface: ClientSurface): string | null {
    const suffixStart = userAgent.lastIndexOf(" (");
    if (suffixStart === -1 || !userAgent.endsWith(")")) return null;
    const suffix = userAgent.slice(suffixStart + 2, -1);
    const nameSeparator = suffix.indexOf("; ");
    if (nameSeparator < 1) return null;
    const reportedProduct = suffix.slice(0, nameSeparator);
    if (reportedProduct !== product || clientSurfaceFromOriginator(reportedProduct) !== surface) return null;
    const version = suffix.slice(nameSeparator + 2);
    return isClientVersion(version) ? version : null;
}

/**
Read the client's own build only when the User-Agent product token
independently names the same recognized client surface the caller resolved.

The product token may be longer than a conventional HTTP product token
("Codex Desktop/…"). The core builds its `User-Agent` as
`<originator>/<core build> …` and appends the final `(<name>; <version>)`
group the app-server's `initialize` contract produces
(`codex-rs/login/src/auth/default_client.rs`,
`codex-rs/app-server/src/request_processors/initialize_processor.rs`), so a
Codex `User-Agent` carries two builds: the one after the product token is
the Codex core's own build, and the one beside the client's identifier is
the build the client reported. A terminal client is the core process, so the
build it names is its own. The Codex app and its VS Code extension drive the
core, so only the build beside their identifier is theirs. The leading
product version is the core's build and engine evidence, so it is never
validated as a client version before the client's own report is read; only a
terminal client, which is that very core process, reads that slot as its
own. The version itself is a strict, bounded dotted numeric version with
optional prerelease/build identifiers. Other providers and browser
User-Agents do not contribute a client version.
*/
export function clientVersionFromUserAgent(userAgent: string | null | undefined, surface: ClientSurface | null): string | null {
    if (surface === null || !userAgent || userAgent.length > 1024 || !isClientOwnBuild(surface, "http_user_agent")) return null;
    const versionSeparator = userAgent.indexOf("/");
    if (versionSeparator < 1) return null;
    const product = userAgent.slice(0, versionSeparator);
    if (clientSurfaceFromOriginator(product) !== surface) return null;
    if (CODEX_PROCESS_CLIENTS.has(surface)) {
        const productVersion = userAgent.slice(versionSeparator + 1);
        const delimiter = productVersion.search(VERSION_DELIMITER_PATTERN);
        const version = delimiter === -1 ? productVersion : productVersion.slice(0, delimiter);
        return isClientVersion(version) ? version : null;
    }
    return reportedClientBuild(userAgent, product, surface);
}

/**
The client surfaces AutoDev names in the coordinator session it issues for a
published surface. A coordinator session id starts with the namespace of the
client the surface serves (`chatgpt:<role>:<workspace>`), so the client is
read from AutoDev's own naming of the surface rather than inferred from the
provider that later executes the work.

A namespace that is not listed here names a surface whose client AutoDev
cannot distinguish -- the local MCP gateway's `local:` namespace, for one,
serves whichever IDE or application opened the session -- and stays
unobserved rather than being guessed into a known surface.
*/
const COORDINATOR_SESSION_SURFACES: Readonly<Record<string, ClientSurface>> = {
    chatgpt: "chatgpt"
};

/**
Maps a coordinator session id onto the client surface that owns it, or `null`
when the namespace names no surface AutoDev can identify.
*/
export function clientSurfaceFromCoordinatorSession(sessionId: string | null | undefined): ClientSurface | null {
    const separator = sessionId?.indexOf(":") ?? -1;
    const namespace = separator === -1 ? (sessionId ?? "").trim().toLowerCase() : sessionId!.slice(0, separator).trim().toLowerCase();
    if (!namespace) return null;
    return Object.hasOwn(COORDINATOR_SESSION_SURFACES, namespace) ? COORDINATOR_SESSION_SURFACES[namespace]! : null;
}

/**
Narrows an untrusted value (a persisted event, a contract field) to a `ClientSurface`.
*/
export function isClientSurface(value: unknown): value is ClientSurface {
    return typeof value === "string" && (CLIENT_SURFACES as readonly string[]).includes(value);
}

const CLIENT_SURFACE_LABELS: Readonly<Record<ClientSurface, string>> = {
    codex_desktop: "Codex app",
    codex_cli: "Codex CLI",
    codex_exec: "codex exec",
    codex_vscode: "Codex VS Code extension",
    claude_code: "Claude Code",
    copilot_cli: "GitHub Copilot CLI",
    minimax_code: "MiniMax Code",
    antigravity_app: "Antigravity app",
    antigravity_cli: "Antigravity CLI",
    antigravity_ide: "Antigravity IDE",
    chatgpt: "ChatGPT",
    other: "Other client"
};

/**
The operator-facing label for a client surface; `null` reads "Not observed".
*/
export function formatClientSurface(surface: ClientSurface | null): string {
    return surface ? CLIENT_SURFACE_LABELS[surface] : "Not observed";
}
