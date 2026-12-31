import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    chatgptGoalConversationDigest,
    type ClientSurface,
    clientSurfaceFromCoordinatorSession,
    clientSurfaceFromOriginator,
    clientSurfaceFromUserAgent,
    clientVersionFromReportedBuild,
    clientVersionFromUserAgent,
    clientVersionLabel,
    clientVersionSourceLabel,
    formatClientSurface,
    hasClientVersionChannel,
    isChatgptObservedSessionId,
    isClientOwnBuild,
    isClientSurface,
    nativeSessionClientFromMarker,
    nativeSessionHostId,
    nativeSessionIdentityForRequestedId,
    parseNativeSessionIdentity
} from "../src/diagnostics/index.ts";

test("maps every known Codex originator onto its client surface", () => {
    assert.equal(clientSurfaceFromOriginator("Codex Desktop"), "codex_desktop");
    assert.equal(clientSurfaceFromOriginator("codex_cli_rs"), "codex_cli");
    assert.equal(clientSurfaceFromOriginator("codex_exec"), "codex_exec");
    assert.equal(clientSurfaceFromOriginator("codex_vscode"), "codex_vscode");
});

test("keeps an unrecognised originator distinct from an unobserved one", () => {
    for (const originator of ["some_future_client", "__proto__", "constructor"]) {
        assert.equal(clientSurfaceFromOriginator(originator), "other");
    }
    assert.equal(clientSurfaceFromOriginator("  "), null);
    assert.equal(clientSurfaceFromOriginator(undefined), null);
    assert.equal(formatClientSurface(null), "Not observed");
    assert.equal(formatClientSurface("codex_desktop"), "Codex app");
});

test("reads the originator from the User-Agent product token", () => {
    assert.equal(clientSurfaceFromUserAgent("codex_exec/0.171.0 (Mac OS 26.5.0; arm64) xterm"), "codex_exec");
    assert.equal(clientSurfaceFromUserAgent("Codex Desktop/0.171.0-alpha.13"), "codex_desktop");
    assert.equal(clientSurfaceFromUserAgent(""), null);
});

test("narrows only the closed surface set", () => {
    assert.equal(isClientSurface("codex_cli"), true);
    assert.equal(isClientSurface("unknown"), false);
    assert.equal(isClientSurface(null), false);
});

test("names the client of a published surface from its coordinator namespace", () => {
    assert.equal(clientSurfaceFromCoordinatorSession("chatgpt:orchestrator:AutoDev"), "chatgpt");
    assert.equal(clientSurfaceFromCoordinatorSession("chatgpt:orchestrator:AutoDev:c-42"), "chatgpt");
    // A namespace AutoDev cannot name stays unobserved rather than being
    // guessed into a known surface.
    assert.equal(clientSurfaceFromCoordinatorSession("local:worker:AutoDev:s-1"), null);
    assert.equal(clientSurfaceFromCoordinatorSession(""), null);
    assert.equal(clientSurfaceFromCoordinatorSession(undefined), null);
});

test("reads a host's declared client marker", () => {
    assert.equal(nativeSessionClientFromMarker("mcode"), "minimax_code");
    assert.equal(nativeSessionClientFromMarker("claude_code"), "claude_code");
    assert.equal(nativeSessionClientFromMarker("copilot_cli"), "copilot_cli");
    assert.equal(nativeSessionClientFromMarker("MCode"), "minimax_code");
    assert.equal(nativeSessionClientFromMarker("codex"), null);
    assert.equal(nativeSessionClientFromMarker(""), null);
    assert.equal(nativeSessionClientFromMarker(undefined), null);
});

test("splits a host-native session's identity into its client and the host's own session id", () => {
    const identity = parseNativeSessionIdentity("native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511");
    assert.deepEqual(identity, {
        client: "minimax_code",
        hostSessionId: "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"
    });
    assert.equal(nativeSessionHostId("native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"), "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511");
    // A host id on its own is not an identity: only the namespaced form is.
    assert.equal(nativeSessionHostId("mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"), null);
});

test("refuses to read an identity whose namespace names no known client", () => {
    assert.equal(parseNativeSessionIdentity("native:codex_cli:abc"), null);
    assert.equal(parseNativeSessionIdentity("native::abc"), null);
    assert.equal(parseNativeSessionIdentity("native:minimax_code:"), null);
    assert.equal(parseNativeSessionIdentity("native:minimax_code"), null);
    assert.equal(parseNativeSessionIdentity("child-explorer-4ce742ca"), null);
    assert.equal(parseNativeSessionIdentity(""), null);
});

test("recognises a gateway-observed ChatGPT session by its namespaced digest", () => {
    assert.equal(isChatgptObservedSessionId("native:chatgpt:0123456789abcdef01234567"), true);
    assert.equal(isChatgptObservedSessionId("native:chatgpt:not-a-digest"), false);
    assert.equal(isChatgptObservedSessionId("native:minimax_code:0123456789abcdef01234567"), false);
    assert.equal(isChatgptObservedSessionId("0123456789abcdef01234567"), false);
});

test("names the host-native identity a host id resolved to, and only that one", () => {
    const hostId = "d6452fe9-3a51-4701-bc27-bb67cf607ff8";
    const recordedId = `native:claude_code:${hostId}`;
    // The operator pasted the host's own id and the session was recorded
    // under its namespaced identity: that identity is the answer.
    assert.equal(nativeSessionIdentityForRequestedId(recordedId, hostId), recordedId);
    // An id that is already the namespaced identity needs no redirect.
    assert.equal(nativeSessionIdentityForRequestedId(recordedId, recordedId), null);
    // A resolution that named a different session is not this session's.
    assert.equal(nativeSessionIdentityForRequestedId(recordedId, "06549874-b574-4153-9f4d-3d4cf1954dff"), null);
    // A session that is not host-native keeps the id the operator typed.
    assert.equal(nativeSessionIdentityForRequestedId("01a0ba14-d54c-78f2-9367-3f80e9a8f75f", hostId), null);
    assert.equal(nativeSessionIdentityForRequestedId(null, hostId), null);
    assert.equal(nativeSessionIdentityForRequestedId(undefined, hostId), null);
});

test("recognizes Copilot CLI session ids as native session aliases", () => {
    const hostId = "copilot-session-123";
    const recordedId = `native:copilot_cli:${hostId}`;

    assert.equal(isClientSurface("copilot_cli"), true);
    assert.equal(formatClientSurface("copilot_cli"), "GitHub Copilot CLI");
    assert.deepEqual(parseNativeSessionIdentity(recordedId), {
        client: "copilot_cli",
        hostSessionId: hostId
    });
    assert.equal(nativeSessionHostId(recordedId), hostId);
    assert.equal(nativeSessionIdentityForRequestedId(recordedId, hostId), recordedId);
});

test("recognizes Antigravity IDE conversation UUIDs as native session aliases", () => {
    const hostId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    const recordedId = `native:antigravity_ide:${hostId}`;

    assert.equal(isClientSurface("antigravity_ide"), true);
    assert.equal(formatClientSurface("antigravity_ide"), "Antigravity IDE");
    assert.deepEqual(parseNativeSessionIdentity(recordedId), {
        client: "antigravity_ide",
        hostSessionId: hostId
    });
    assert.equal(nativeSessionHostId(recordedId), hostId);
    assert.equal(nativeSessionIdentityForRequestedId(recordedId, hostId), recordedId);
});

test("goal conversation identity preserves the existing domain-separated SHA256 bytes", () => {
    for (const key of ["a".repeat(24), "0123456789abcdef01234567", "é雪😀", 'escaped\n"', ""]) {
        const expected = createHash("sha256")
            .update(JSON.stringify(["conversation", key]), "utf8")
            .digest("hex");
        assert.equal(chatgptGoalConversationDigest(key), expected);
        assert.notEqual(chatgptGoalConversationDigest(key), createHash("sha256").update(key, "utf8").digest("hex"));
    }
});

test("reads an exact client version only from the product token of the resolved surface", () => {
    const version = (userAgent: string | null, surface: ClientSurface | null): string | null => clientVersionFromUserAgent(userAgent, surface);
    assert.equal(version("codex_cli_rs/0.171.0 (Mac OS 26.5.0; arm64) xterm", "codex_cli"), "0.171.0");
    assert.equal(version("codex_exec/0.171.0 (Mac OS 26.5.0; arm64) xterm", "codex_exec"), "0.171.0");
    // A terminal client is the Codex core itself, so both builds it carries
    // are its own.
    assert.equal(version("codex-tui/0.169.0 (Ubuntu 24.4.0; x86_64) xterm-256color (codex-tui; 0.169.0)", "codex_cli"), "0.169.0");
    // A User-Agent that names another product never lends its version.
    assert.equal(version("codex_exec/0.171.0", "codex_cli"), null);
    assert.equal(version("Mozilla/5.0 (Macintosh)", "chatgpt"), null);
    assert.equal(version("some_future_client/1.0.0", "other"), null);
    assert.equal(version("codex_exec/0.171.0", null), null);
    assert.equal(version(null, "codex_exec"), null);
    // Only a strict bounded version is carried.
    assert.equal(version("codex_exec/not-a-version", "codex_exec"), null);
    assert.equal(version("codex_exec/1.2.3<script>", "codex_exec"), null);
    assert.equal(version(`codex_exec/${"1".repeat(80)}`, "codex_exec"), null);
});

test("a peer that names itself in its request reports its own build", () => {
    const version = (userAgent: string | null, surface: ClientSurface | null): string | null => clientVersionFromUserAgent(userAgent, surface);
    // The Codex app and its VS Code extension drive `codex app-server`, whose
    // `initialize` contract carries the client's `clientInfo.version`; the
    // app-server presents that build beside the client's own identifier. The
    // build after the product token is the Codex core the client embeds.
    assert.equal(
        version("Codex Desktop/0.178.0-alpha.5 (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 26.1212.42035)", "codex_desktop"),
        "26.1212.42035"
    );
    assert.equal(version("codex_vscode/0.178.0 (Windows 10.0.26200; x86_64) unknown (codex_vscode; 0.5.12)", "codex_vscode"), "0.5.12");
    // The embedded core version does not need to be reinterpreted as the
    // client's version; the final matching host report is the evidence.
    assert.equal(version("Codex Desktop/unknown-core (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 1.28.3)", "codex_desktop"), "1.28.3");
    // A matching-looking group elsewhere in the User-Agent is not the final
    // clientInfo suffix and cannot lend its version.
    assert.equal(version("Codex Desktop/0.178.0 (Codex Desktop; 9.9.9) unknown (Ubuntu 24.4.0; x86_64)", "codex_desktop"), null);
    // The core's build is the core's: a client that drives it reports its own
    // build beside its identifier, or reports no client build at all.
    assert.equal(version("Codex Desktop/0.178.0-alpha.5 (Ubuntu 24.4.0; x86_64) unknown", "codex_desktop"), null);
    assert.equal(version("Codex Desktop/0.178.0-alpha.5 (Ubuntu 24.4.0; x86_64) unknown (codex-tui; 0.169.0)", "codex_desktop"), null);
    // A product the resolved surface does not name never lends its version.
    assert.equal(version("claude-code/2.1.358", "claude_code"), null);
    assert.equal(version("Mozilla/5.0 (Macintosh)", "chatgpt"), null);
    assert.equal(version("some_future_client/1.0.0", "other"), null);
    assert.equal(isClientOwnBuild("codex_desktop", "http_user_agent"), true);
    assert.equal(isClientOwnBuild("codex_vscode", "http_user_agent"), true);
    assert.equal(isClientOwnBuild("codex_cli", "http_user_agent"), true);
    assert.equal(isClientOwnBuild("codex_exec", "http_user_agent"), true);
    assert.equal(isClientOwnBuild("claude_code", "http_user_agent"), false);
    assert.equal(isClientOwnBuild("antigravity_ide", "http_user_agent"), false);
    assert.equal(isClientOwnBuild("chatgpt", "http_user_agent"), false);
    assert.equal(isClientOwnBuild("other", "http_user_agent"), false);
    assert.equal(isClientOwnBuild(null, "http_user_agent"), false);
    // A build a host recorded about the engine it runs is the engine's: the
    // Codex core writes it into the session metadata it wrote itself.
    assert.equal(isClientOwnBuild("codex_desktop", "codex_session_meta"), false);
    assert.equal(isClientOwnBuild("codex_vscode", "codex_session_meta"), false);
    assert.equal(isClientOwnBuild("codex_cli", "codex_session_meta"), true);
    assert.equal(isClientOwnBuild("codex_exec", "codex_session_meta"), true);
    assert.equal(isClientOwnBuild("claude_code", "codex_session_meta"), false);
    assert.equal(hasClientVersionChannel("codex_desktop"), true);
    assert.equal(hasClientVersionChannel("codex_vscode"), true);
    assert.equal(hasClientVersionChannel("codex_cli"), true);
    assert.equal(hasClientVersionChannel("claude_code"), false);
    assert.equal(hasClientVersionChannel("copilot_cli"), false);
    assert.equal(hasClientVersionChannel("minimax_code"), false);
    assert.equal(hasClientVersionChannel("antigravity_ide"), false);
    assert.equal(hasClientVersionChannel("chatgpt"), false);
    assert.equal(hasClientVersionChannel(null), false);
});

test("the client's own build is the app-server's final group, and the leading product version is the core's build", () => {
    const version = (userAgent: string, surface: ClientSurface): string | null => clientVersionFromUserAgent(userAgent, surface);
    // The core builds `User-Agent` as `<originator>/<core build> …` and
    // appends the `clientInfo` the app-server's `initialize` handler was
    // given as the final `(<name>; <version>)` group.
    const desktop = "Codex Desktop/0.178.0-alpha.5 (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 26.1212.42035)";
    // The app's own build is the final group; the leading one is the
    // bundled core's and is never the app's version.
    assert.equal(version(desktop, "codex_desktop"), "26.1212.42035");
    assert.equal(version("codex_vscode/0.178.0 (Windows 10.0.26200; x86_64) unknown (codex_vscode; 0.5.12)", "codex_vscode"), "0.5.12");
    // The suffix is the app-server's `{name}; {version}` format.
    assert.equal(version("Codex Desktop/0.178.0 (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop;26.1212.42035)", "codex_desktop"), null);
    // A terminal client is the core process, so its leading product version
    // is its own build.
    assert.equal(version("codex_cli_rs/0.171.0 (Mac OS 26.5.0; arm64) xterm", "codex_cli"), "0.171.0");
});

test("only the final parenthesized group is the client's report, and the core's product token is engine evidence", () => {
    const version = (userAgent: string, surface: ClientSurface): string | null => clientVersionFromUserAgent(userAgent, surface);
    // The app-server appends exactly one final `(<clientInfo.name>;
    // <clientInfo.version>)`, so a group with the right name and a version
    // anywhere earlier in the header is not the client's report.
    assert.equal(version("Codex Desktop/0.178.0 (Codex Desktop; 9.9.9) unknown (Ubuntu 24.4.0; x86_64)", "codex_desktop"), null);
    assert.equal(
        version("Codex Desktop/0.178.0 (Codex Desktop; 9.9.9) (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 26.1212.42035)", "codex_desktop"),
        "26.1212.42035"
    );
    // The leading product version is the Codex core's build: it is engine
    // evidence, so it is never validated as a client version before the
    // client's own report is read.
    assert.equal(version("Codex Desktop/unknown-core (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 1.28.3)", "codex_desktop"), "1.28.3");
    assert.equal(version("Codex Desktop/1.2.3.4.5 (Ubuntu 24.4.0; x86_64) unknown (Codex Desktop; 2.0.0)", "codex_desktop"), "2.0.0");
    // A terminal client is the core process, so that slot is its own build
    // and has to be one.
    assert.equal(version("codex_cli_rs/unknown-core (Mac OS 26.5.0; arm64) xterm", "codex_cli"), null);
});

test("labels a client version by the surface the client runs on", () => {
    assert.equal(clientVersionLabel("codex_cli"), "CLI version");
    assert.equal(clientVersionLabel("codex_exec"), "CLI version");
    assert.equal(clientVersionLabel("copilot_cli"), "CLI version");
    assert.equal(clientVersionLabel("codex_desktop"), "App version");
    assert.equal(clientVersionLabel("codex_vscode"), "IDE version");
    assert.equal(clientVersionLabel("antigravity_ide"), "IDE version");
    assert.equal(clientVersionLabel("antigravity_app"), "App version");
    assert.equal(clientVersionLabel("antigravity_cli"), "CLI version");
    assert.equal(clientVersionLabel("claude_code"), "Client version");
    assert.equal(clientVersionLabel("minimax_code"), "Client version");
    assert.equal(clientVersionLabel("chatgpt"), "Client version");
    assert.equal(clientVersionLabel("other"), "Client version");
    assert.equal(clientVersionLabel(null), "Client version");
});

test("names the evidence a client version came from", () => {
    assert.equal(clientVersionSourceLabel("codex_session_meta"), "Codex session metadata");
    assert.equal(clientVersionSourceLabel("http_user_agent"), "client request User-Agent");
});

test("a reported build becomes a client version only when the client is the program that reported it", () => {
    assert.deepEqual(clientVersionFromReportedBuild("codex_cli", "0.169.0", "codex_session_meta"), {
        version: "0.169.0",
        source: "codex_session_meta"
    });
    assert.deepEqual(clientVersionFromReportedBuild("codex_exec", "0.169.0", "http_user_agent"), {
        version: "0.169.0",
        source: "http_user_agent"
    });
    // The build the Codex core recorded is the core's, not the app's.
    assert.equal(clientVersionFromReportedBuild("codex_desktop", "0.169.0", "codex_session_meta"), null);
    assert.equal(clientVersionFromReportedBuild("codex_vscode", "0.169.0", "codex_session_meta"), null);
    assert.equal(clientVersionFromReportedBuild("claude_code", "2.1.358", "codex_session_meta"), null);
    // The app's own reported build is the app's.
    assert.deepEqual(clientVersionFromReportedBuild("codex_desktop", "1.2.3", "http_user_agent"), {
        version: "1.2.3",
        source: "http_user_agent"
    });
    assert.equal(clientVersionFromReportedBuild("chatgpt", "1.0.0", "http_user_agent"), null);
    assert.equal(clientVersionFromReportedBuild(null, "0.169.0", "codex_session_meta"), null);
    // An unbounded or malformed version is never carried.
    assert.equal(clientVersionFromReportedBuild("codex_cli", "<script>", "codex_session_meta"), null);
    assert.equal(clientVersionFromReportedBuild("codex_cli", null, "codex_session_meta"), null);
});
