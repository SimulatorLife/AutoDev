import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    chatgptGoalConversationDigest,
    clientSurfaceFromCoordinatorSession,
    clientSurfaceFromOriginator,
    clientSurfaceFromUserAgent,
    formatClientSurface,
    isChatgptObservedSessionId,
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
