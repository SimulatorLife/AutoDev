import assert from "node:assert/strict";
import test from "node:test";

import {
    APPROVAL_POLICIES,
    isAllocationRefusalReason,
    isApprovalPolicy,
    isManagedTurnDenial,
    isOpenTelemetrySpanId,
    isOpenTelemetryTraceId,
    isSkillEligibleForRole,
    validateAgentDefinition
} from "../src/index.ts";

test("validateAgentDefinition validates required fields", () => {
    const invalid = validateAgentDefinition({});
    assert.equal(invalid.valid, false);
    assert.ok(invalid.errors.length >= 2);

    const valid = validateAgentDefinition({
        id: "orchestrator",
        role: "orchestrator",
        kind: "orchestrator"
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.errors.length, 0);
});

test("isSkillEligibleForRole checks role list accurately", () => {
    const list = [
        { skill: "orchestration", roles: ["orchestrator", "worker"], roleAssignment: "explicit" },
        { skill: "debug", roles: ["smart"], roleAssignment: "explicit" }
    ] as const;
    assert.equal(isSkillEligibleForRole("orchestration", "orchestrator", list), true);
    assert.equal(isSkillEligibleForRole("orchestration", "explorer", list), false);
    assert.equal(isSkillEligibleForRole("unknown", "orchestrator", list), false);
});

test("OpenTelemetry trace and span identifiers require valid non-zero W3C ids", () => {
    assert.equal(isOpenTelemetryTraceId("0123456789abcdef0123456789abcdef"), true);
    assert.equal(isOpenTelemetryTraceId("0".repeat(32)), false);
    assert.equal(isOpenTelemetryTraceId("not-a-trace-id"), false);
    assert.equal(isOpenTelemetrySpanId("0123456789abcdef"), true);
    assert.equal(isOpenTelemetrySpanId("0".repeat(16)), false);
    assert.equal(isOpenTelemetrySpanId("offline_012345"), false);
    assert.equal(isOpenTelemetrySpanId(null), false);
});

test("APPROVAL_POLICIES is the one place the approval vocabulary is written", () => {
    assert.deepEqual([...APPROVAL_POLICIES], ["never", "on-request"]);
    for (const policy of APPROVAL_POLICIES) {
        assert.equal(isApprovalPolicy(policy), true, `${policy} must validate`);
    }
});

test("isApprovalPolicy fails fast on anything outside the vocabulary", () => {
    for (const invalid of ["", "always", "on-demand", "Never", "ON_REQUEST", null, undefined, 0, false, {}, ["never"]]) {
        assert.equal(isApprovalPolicy(invalid), false, `${JSON.stringify(invalid) ?? String(invalid)} must be rejected`);
    }
});

test("managed turn denial and allocation refusal vocabularies include reasoning_effort_unsupported", () => {
    assert.equal(isAllocationRefusalReason("reasoning_effort_unsupported"), true);
    assert.equal(isAllocationRefusalReason("agent_occupancy_unavailable"), true);
    assert.equal(isAllocationRefusalReason("selected"), false);
    for (const valid of [
        "agent_limit_per_session",
        "agent_limit_across_sessions",
        "agent_occupancy_unavailable",
        "session_turn_in_progress",
        "reasoning_effort_unsupported",
        "candidate_unavailable",
        "quota_exhausted",
        "rate_limited"
    ]) {
        assert.equal(isManagedTurnDenial(valid), true, `${valid} must validate`);
    }
    for (const invalid of [null, undefined, "", "selected", "cooling_down", "unknown_reason", 123, {}]) {
        assert.equal(isManagedTurnDenial(invalid), false, `${JSON.stringify(invalid) ?? String(invalid)} must be rejected`);
    }
});
