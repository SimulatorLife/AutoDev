import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { checkRemoteBackendCredentials } from "../src/platform/install-check.ts";

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

/**
A canonical declaration that names one remote backend whose credential is
`FIXTURE_REMOTE_API_KEY`, and one local server that needs no credential.
*/
const DECLARATION = `{
    "mcpServers": {
        "filesystem": {
            "command": "bash",
            "args": ["-lc", "exec run-autodev-mcp.sh filesystem"]
        },
        "remote-docs": {
            "command": "bash",
            "args": ["-lc", "exec run-autodev-mcp.sh remote-docs"]
        }
    },
    "gatewayBackends": {
        "remote-docs": {
            "url": "https://mcp.example.invalid/mcp",
            "bearer_token_env_var": "FIXTURE_REMOTE_API_KEY"
        }
    }
}
`;

function repositoryFixture(): string {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-install-check-credentials-"));
    createdRoots.push(temporary);
    const root = realpathSync(temporary);
    mkdirSync(path.join(root, ".rulesync"), { recursive: true });
    writeFileSync(path.join(root, ".rulesync", "mcp.jsonc"), DECLARATION, "utf8");
    return root;
}

function captureLines(run: () => void): string[] {
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        lines.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        run();
    } finally {
        process.stdout.write = original;
    }
    return lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

test("the install check names a declared remote backend whose credential is missing", () => {
    const repositoryRoot = repositoryFixture();
    const lines = captureLines(() => {
        checkRemoteBackendCredentials(repositoryRoot, { HOME: repositoryRoot, CODEX_HOME: path.join(repositoryRoot, ".codex") });
    });
    assert.deepEqual(
        lines.filter((line) => line.startsWith("unavailable-mcp-backend")),
        ["unavailable-mcp-backend remote-docs needs FIXTURE_REMOTE_API_KEY"]
    );
});

test("the install check says nothing about a remote backend whose credential is configured", () => {
    const repositoryRoot = repositoryFixture();
    const lines = captureLines(() => {
        checkRemoteBackendCredentials(repositoryRoot, {
            HOME: repositoryRoot,
            CODEX_HOME: path.join(repositoryRoot, ".codex"),
            FIXTURE_REMOTE_API_KEY: "fixture-secret-value"
        });
    });
    assert.deepEqual(
        lines.filter((line) => line.startsWith("unavailable-mcp-backend")),
        []
    );
    // The report names the credential, never its value.
    assert.ok(!lines.join("\n").includes("fixture-secret-value"));
});
