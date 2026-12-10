import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { recordRouterEvent } from "@simulatorlife/autodev-runtime/router/events";
import { getRouterStatus, resetRouterTelemetry } from "@simulatorlife/autodev-runtime/router/http";
import { getDefaultUsageTracker, safePrivacyWorkspace } from "@simulatorlife/autodev-runtime/router/usage";

type JsonObject = Record<string, unknown>;
type Operation = JsonObject & { op: string };
type Scenario = { operations: Operation[] };
type Contract = { schema: string; scenarios: Record<string, Scenario> };

const importedContract = await import("./fixtures/contracts/workspace-attribution-contract.json", { with: { type: "json" } });
const contract = (importedContract.default ?? importedContract) as Contract;
assert.equal(contract.schema, "autodev-workspace-attribution-v5");

const stringValue = (op: Operation, key: string): string => String(op[key]);

function resetAll() {
    resetRouterTelemetry();
    getDefaultUsageTracker().resetAttributionDiagnostics();
}

function workspace(key: string): unknown {
    const status = getRouterStatus() as JsonObject;
    const usage = status.usage as JsonObject;
    const byWorkspace = usage.byWorkspace as JsonObject;
    return byWorkspace[key];
}

function pathValue(object: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((value, part) => (value && typeof value === "object" ? (value as JsonObject)[part] : undefined), object);
}

function didRunAssertOperation(name: string, op: Operation): boolean {
    if (op.op === "privacyHelper") {
        assert.equal(safePrivacyWorkspace(op.path), op.expected, `${name}: privacy normalization`);
        assert.equal(safePrivacyWorkspace(op.path).includes("/Users/"), false);
        return true;
    }
    if (op.op === "assert") {
        const workspaceKey = stringValue(op, "workspace");
        const field = stringValue(op, "field");
        const observedValue = pathValue(workspace(workspaceKey), field);
        assert.deepEqual(observedValue, op.expected, `${name}: ${workspaceKey}.${field}`);
        return true;
    }
    if (op.op === "assertFieldAbsent") {
        const workspaceKey = stringValue(op, "workspace");
        const field = stringValue(op, "field");
        const observedValue = pathValue(workspace(workspaceKey), field);
        assert.equal(observedValue, undefined, `${name}: ${workspaceKey}.${field} must not be published`);
        return true;
    }
    return false;
}

function runOperation(name: string, op: Operation): void {
    if (didRunAssertOperation(name, op)) return;
    if (op.op === "record") {
        recordRouterEvent({
            phase: stringValue(op, "phase"),
            requestId: stringValue(op, "requestId"),
            provider: "claude",
            model: "sonnet",
            workspace: { key: stringValue(op, "workspace") },
            outcome: "success",
            elapsedMs: 1
        });
        return;
    }
    if (op.op === "skillRead") {
        getDefaultUsageTracker().recordSkillRead({
            eventId: stringValue(op, "eventId"),
            skill: stringValue(op, "skill"),
            outcome: "read",
            workspace: stringValue(op, "workspace")
        });
        return;
    }
    throw new Error(`${name}: unknown operation ${op.op}`);
}

describe("workspace attribution contract", () => {
    for (const [name, scenario] of Object.entries(contract.scenarios)) {
        test(name, () => {
            resetAll();
            try {
                for (const op of scenario.operations) runOperation(name, op);
            } finally {
                resetAll();
            }
        });
    }
});
