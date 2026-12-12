import assert from "node:assert/strict";
import test from "node:test";

import { safeAutoDevelopmentAgentRole } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import {
    validatedAutoDevelopmentOtelResourceAttributes,
    withAutoDevelopmentOtelResourceContext
} from "@simulatorlife/autodev-runtime/telemetry/otel-resource-context";
import { safeAutoDevelopmentWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";

test("AutoDev OTel resource context is bounded, source-owned, and preserves other attributes", () => {
    const environment = {
        OTEL_RESOURCE_ATTRIBUTES: "service.name=copilot,autodev.workspace=stale,custom.label=one%2Ctwo,autodev.agent.role=old"
    };
    const updated = withAutoDevelopmentOtelResourceContext(environment, "SimulatorLife/AutoDev", "worker");

    assert.equal(
        updated.OTEL_RESOURCE_ATTRIBUTES,
        "service.name=copilot,custom.label=one%2Ctwo,autodev.workspace=SimulatorLife%2FAutoDev,autodev.agent.role=worker"
    );
    assert.equal(
        environment.OTEL_RESOURCE_ATTRIBUTES,
        "service.name=copilot,autodev.workspace=stale,custom.label=one%2Ctwo,autodev.agent.role=old",
        "per-request context must not mutate the parent environment"
    );
});

test("missing or unsafe context cannot inherit stale AutoDev resource identity", () => {
    const updated = withAutoDevelopmentOtelResourceContext(
        {
            OTEL_RESOURCE_ATTRIBUTES: "service.name=bridge,autodev.workspace=stale,autodev.agent.role=old"
        },
        "/Users/private/AutoDev",
        "unattributed"
    );

    assert.equal(updated.OTEL_RESOURCE_ATTRIBUTES, "service.name=bridge");
    assert.equal(safeAutoDevelopmentWorkspaceKey("file:///Users/private/AutoDev"), null);
    assert.equal(safeAutoDevelopmentWorkspaceKey("unknown"), null);
    assert.equal(safeAutoDevelopmentAgentRole("unattributed"), null);
    assert.equal(safeAutoDevelopmentAgentRole("worker"), "worker");
});

test("long canonical workspace keys remain bounded while path labels stay limited", () => {
    const canonical = `owner/${"r".repeat(94)}`;
    assert.ok(canonical.length > 64 && canonical.length <= 100);
    assert.equal(safeAutoDevelopmentWorkspaceKey(canonical), canonical);
    assert.equal(safeAutoDevelopmentWorkspaceKey("a".repeat(65)), null);
    assert.equal(safeAutoDevelopmentWorkspaceKey(`owner/${"r".repeat(95)}`), null);
});

test("child MCP resource context forwards only validated AutoDev identity", () => {
    assert.equal(
        validatedAutoDevelopmentOtelResourceAttributes({
            OTEL_RESOURCE_ATTRIBUTES: "service.name=claude,autodev.workspace=SimulatorLife%2FAutoDev,autodev.agent.role=worker,custom.value=secret"
        }),
        "autodev.workspace=SimulatorLife%2FAutoDev,autodev.agent.role=worker"
    );
    assert.equal(
        validatedAutoDevelopmentOtelResourceAttributes({
            OTEL_RESOURCE_ATTRIBUTES: "autodev.workspace=%2FUsers%2Fprivate,autodev.agent.role=unknown"
        }),
        null
    );
    assert.equal(
        validatedAutoDevelopmentOtelResourceAttributes({
            OTEL_RESOURCE_ATTRIBUTES: "autodev.workspace=valid,autodev.workspace=%2FUsers%2Fprivate,autodev.agent.role=worker"
        }),
        "autodev.agent.role=worker",
        "a later invalid duplicate fails closed instead of falling back to an earlier value"
    );
});
