import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createLeaseCommandBackend, type LeaseCommandBackend } from "../../runtime/src/cli/lease.ts";
import { commandRunDirectories, createWorkspaceLease } from "../../runtime/src/mcp/commands-main.ts";
import { createLeaseCli } from "../../runtime/src/operations/host/lifecycle.ts";

interface CliResult {
    readonly exitCode: number;
    readonly output: string;
}

async function serve(argv: string[], backend: LeaseCommandBackend): Promise<CliResult> {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    let exitCode = 0;
    let output = "";
    try {
        type ServableCli = Pick<ReturnType<typeof createLeaseCli>, "serve">;
        await (createLeaseCli(backend) as ServableCli).serve(argv, {
            stdout: (chunk) => {
                output += chunk;
            },
            exit: (code) => {
                exitCode = code;
            }
        });
        return { exitCode: process.exitCode ?? exitCode, output };
    } finally {
        process.exitCode = previousExitCode;
    }
}

function fixtureBackend(overrides: Partial<LeaseCommandBackend> = {}): LeaseCommandBackend {
    return {
        location: "/tmp/autodev/run",
        list: () => ["abc123  held  holder 42 (running)  command 43 (running)"],
        release: () => ({ released: true, reason: "released on operator authority" }),
        ...overrides
    };
}

test("the Incur lease listing says which state home it read", async () => {
    const result = await serve(["list"], fixtureBackend());

    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.output, /Run directory: \/tmp\/autodev\/run/u);
    assert.match(result.output, /abc123 {2}held/u);
});

test("a lease that cannot be released is refused, not reported as released", async () => {
    let capturedForce: boolean | null = null;
    const result = await serve(
        ["release", "abc123"],
        fixtureBackend({
            list: () => [],
            release: (_workspaceKey, isForced) => {
                capturedForce = isForced;
                return {
                    released: false,
                    reason: "the lease cannot be verified as abandoned"
                };
            }
        })
    );

    assert.equal(result.exitCode, 1, result.output);
    assert.equal(capturedForce, false);
    assert.match(result.output, /The lease was not released/u);
});

test("--force is what releases a lease the Runtime cannot prove is abandoned", async () => {
    const forced: boolean[] = [];
    const result = await serve(
        ["release", "abc123", "--force"],
        fixtureBackend({
            list: () => [],
            release: (_workspaceKey, isForced) => {
                forced.push(isForced);
                return {
                    released: true,
                    reason: "released on the operator's authority"
                };
            }
        })
    );

    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(forced, [true]);
    assert.match(result.output, /The lease for abc123 was released/u);
});

test("releasing a lease requires a workspace key", async () => {
    const result = await serve(["release"], fixtureBackend());

    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /workspaceKey/u);
});

test("lease diagnostics inspect the CLI and actual gateway state roots", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-lease-cli-"));
    const [cli, gateway] = commandRunDirectories({}, home);
    const backend = createLeaseCommandBackend({}, home);
    try {
        assert.deepEqual(backend.list(), []);
        assert.equal(existsSync(cli!), false);
        assert.equal(existsSync(gateway!), false);

        const held = createWorkspaceLease(gateway!, "test-workspace").tryAcquire();
        assert.ok(held);
        try {
            assert.equal(backend.list().length, 1);
            const listing = await serve(["list"], backend);
            assert.equal(listing.exitCode, 0, listing.output);
            assert.ok(listing.output.includes(gateway!));
            assert.match(listing.output, /test-workspace {2}held/u);
            assert.match(backend.list()[0]!, /supervisor not recorded/u);
            assert.equal(backend.release("test-workspace", true).released, false);

            // A duplicate recovery guard is not permission to select one at random.
            const competing = createWorkspaceLease(cli!, "test-workspace").tryAcquire();
            assert.ok(competing);
            try {
                assert.equal(backend.list().length, 2);
                const release = backend.release("test-workspace", true);
                assert.equal(release.released, false);
                assert.match(release.reason, /multiple run directories/u);
            } finally {
                competing.release();
            }
        } finally {
            held.release();
        }
        assert.deepEqual(backend.list(), []);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("explicit provider state home is not inspected twice", () => {
    const home = "/operator";
    assert.deepEqual(commandRunDirectories({ CODEX_HOME: "/operator/custom-codex" }, home), ["/operator/custom-codex/run"]);
    assert.deepEqual(
        commandRunDirectories(
            {
                AUTODEV_HOME: "/operator/custom-autodev",
                CODEX_HOME: "/operator/custom-codex"
            },
            home
        ),
        ["/operator/custom-autodev/run", "/operator/custom-codex/run"]
    );
});
