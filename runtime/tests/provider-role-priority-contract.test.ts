import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { isProviderRolePriority, PROVIDER_ROLES, providerRoleSchema } from "@simulatorlife/autodev-core";

import { providerRoutingUpdateSchema } from "../src/shared/provider-routing-contract.ts";

const runtimeRoot = path.join(import.meta.dirname, "..");

function source(relativePath: string): string {
    return readFileSync(path.join(runtimeRoot, relativePath), "utf8");
}

const PRIORITIES = [1, 2, 3, "auto", "disabled"] as const;
const NOT_PRIORITIES = [0, 4, -1, "1", "P1", "Auto", "AUTO", "", null, {}, ["auto"]];

function isAcceptedPriority(priority: unknown): boolean {
    return providerRoutingUpdateSchema.safeParse({ provider: "claude", scope: "subagent", priority, model: null }).success;
}

test("the Runtime's routing contract takes its roles and priorities from Core", () => {
    // One membership source: the Runtime's contract asks Core's schemas, so a
    // role or priority Core gains is one the Runtime accepts, and a priority
    // the Runtime once listed itself is not a second list to keep in step.
    assert.deepEqual(PROVIDER_ROLES, providerRoleSchema.options);
    for (const priority of PRIORITIES) {
        assert.equal(isAcceptedPriority(priority), true, `${String(priority)} is a priority`);
        assert.equal(isProviderRolePriority(priority), true, `${String(priority)} is a priority`);
    }
    for (const value of NOT_PRIORITIES) {
        assert.equal(isAcceptedPriority(value), false, `${JSON.stringify(value)} is not a priority`);
        assert.equal(isProviderRolePriority(value), false, `${JSON.stringify(value)} is not a priority`);
    }
    for (const role of PROVIDER_ROLES) {
        assert.equal(
            providerRoutingUpdateSchema.safeParse({ provider: "claude", scope: role, priority: "auto", model: null }).success,
            true,
            `${role} is a role`
        );
    }
    assert.equal(providerRoutingUpdateSchema.safeParse({ provider: "claude", scope: "worker", priority: "auto", model: null }).success, false);
});

test("the Runtime holds no second copy of the provider role priority vocabulary", () => {
    // A priority list kept beside Core's schema is a second membership
    // source: it drifts, and the drift stays invisible until a provider is
    // refused a priority it was granted.
    for (const file of ["src/router/routing.ts", "src/control-api/provider-routing-mutations.ts"]) {
        const text = source(file);
        assert.doesNotMatch(text, /PROVIDER_ROLE_PRIORITIES/u, `${file} must not keep its own priority set`);
        assert.doesNotMatch(text, /new Set\(\[1, 2, 3, "auto", "disabled"\]\)/u, `${file} must not keep its own priority set`);
        assert.match(text, /isProviderRolePriority/u, `${file} must ask Core what a priority is`);
    }
    const contract = source("src/shared/provider-routing-contract.ts");
    assert.match(contract, /providerRolePrioritySchema/u);
    assert.match(contract, /providerRoleSchema/u);
    assert.doesNotMatch(contract, /z\.enum\(\["orchestrator", "subagent"\]\)/u);
    const operations = source("src/operations/autodev.ts");
    assert.match(operations, /providerRolePrioritySchema/u);
    assert.match(operations, /providerRoleSchema/u);
});
