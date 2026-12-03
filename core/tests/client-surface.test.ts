import assert from "node:assert/strict";
import test from "node:test";

import {
    clientSurfaceFromCoordinatorSession,
    clientSurfaceFromOriginator,
    clientSurfaceFromUserAgent,
    formatClientSurface,
    isClientSurface,
    nativeSessionClientFromMarker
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
