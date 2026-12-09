import assert from "node:assert/strict";
import test from "node:test";

import {
    clientSurfaceFromCoordinatorSession,
    clientSurfaceFromOriginator,
    clientSurfaceFromUserAgent,
    formatClientSurface,
    isChatgptObservedSessionId,
    isClientSurface,
    isSameSessionIdentity,
    nativeSessionClientFromMarker,
    nativeSessionHostId,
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

test("a host's own session id and its namespaced identity are one session", () => {
    assert.equal(isSameSessionIdentity("mvs_ccc0f15d0dcd4c649d6bbe15b7a82511", "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"), true);
    assert.equal(
        isSameSessionIdentity("native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511", "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"),
        true
    );
    // Two clients that agree on a host id are two different sessions.
    assert.equal(
        isSameSessionIdentity("native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511", "native:claude_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"),
        false
    );
    assert.equal(isSameSessionIdentity("child-explorer-4ce742ca", "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"), false);
    assert.equal(isSameSessionIdentity("child-explorer-4ce742ca", "child-explorer-4ce742ca"), true);
    assert.equal(isSameSessionIdentity("child-explorer-4ce742ca", "child-explorer-35a34545"), false);
});
