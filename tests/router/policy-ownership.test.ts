import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/**
The Runtime's canonical selection and admission policy has one owner, and
neither the policy nor the contract it reads is required to exist for a
process to start.

Two separate documents are involved: the routing configuration (which
providers, tiers and roles exist) and the execution contract (which roles and
provider capabilities exist). Both are configuration, so both are read when a
caller needs them -- not when a module is imported. The Runtime's ingress
proves the point: it imports the policy to admit a specialized allocation, and
it has to boot to serve worker generations whether or not either document has
been rendered yet.
*/
const repositoryRoot = path.join(import.meta.dirname, "..", "..");

function runNode(
    script: string,
    environment: NodeJS.ProcessEnv
): {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
} {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { ...process.env, ...environment }
    });
    return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? ""
    };
}

test("importing the routing policy does not require a routing configuration", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-routing-import-"));
    try {
        const missing = path.join(directory, "absent-model-routing.json");
        const result = runNode(
            [
                'import { loadRoutingConfig, RoutingPolicy } from "./runtime/src/router/routing.ts";',
                "console.log(typeof RoutingPolicy);",
                "try { loadRoutingConfig(); console.log('loaded'); }",
                "catch (error) { console.log('refused:' + (error instanceof Error ? error.code : 'unknown')); }"
            ].join("\n"),
            { CODEX_ROUTER_CONFIG_FILE: missing }
        );
        assert.equal(result.status, 0, result.stderr);
        // The module imported with no configuration on disk, and the refusal
        // happened when the configuration was asked for.
        assert.match(result.stdout, /function/u);
        assert.match(result.stdout, /refused:ENOENT/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("importing the execution contract does not require the contract document", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-contract-import-"));
    try {
        const malformed = path.join(directory, "execution-contract.json");
        writeFileSync(malformed, "{ this is not json", "utf8");
        const result = runNode(
            [
                'import { getDefaultExecutionContract, isExecutionContractObserved } from "./runtime/src/shared/execution-contract.ts";',
                "const contract = getDefaultExecutionContract();",
                "console.log(Object.keys(contract.roles).length, isExecutionContractObserved());"
            ].join("\n"),
            { CODEX_EXECUTION_CONTRACT_FILE: malformed }
        );
        assert.equal(result.status, 0, result.stderr);
        // An unreadable contract is an empty contract that nobody observed --
        // never a crash, and never a contract read at import time.
        assert.match(result.stdout, /^0 false$/mu);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the execution contract has exactly one owner", () => {
    // A second reader of the same document is a second contract. A contract
    // that reads eagerly is what stops the ingress from booting, so the
    // duplicate is removed rather than converted.
    assert.equal(existsSync(path.join(repositoryRoot, "runtime/src/router/execution-contract.ts")), false);
    assert.equal(existsSync(path.join(repositoryRoot, "runtime/src/shared/execution-contract.ts")), true);
    // No router module may read the contract document itself or keep its own
    // copy of the parsed contract.
    const routerDirectory = path.join(repositoryRoot, "runtime/src/router");
    const routerEntries = readdirSync(routerDirectory, { withFileTypes: true });
    for (const entry of routerEntries) {
        if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
        const source = readFileSync(path.join(routerDirectory, entry.name), "utf8");
        assert.doesNotMatch(source, /execution-contract\.json/u, `runtime/src/router/${entry.name} must not read the contract document itself`);
        assert.doesNotMatch(source, /export const EXECUTION_CONTRACT\b/u, `runtime/src/router/${entry.name} must not hold its own contract constant`);
    }
});

test("the process-wide routing policy binding is separate from the policy owner", () => {
    // The policy is the canonical owner; the binding of that policy to this
    // process is what reads the configuration. Keeping them apart is what lets
    // a process import the policy without requiring the configuration.
    assert.equal(existsSync(path.join(repositoryRoot, "runtime/src/router/routing.ts")), true);
    assert.equal(existsSync(path.join(repositoryRoot, "runtime/src/router/routing-state.ts")), true);
});
