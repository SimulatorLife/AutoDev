import assert from "node:assert/strict";
import test from "node:test";

import { playtestEvidenceLocatorSchema, PLAYTESTS_LOCATOR_KINDS } from "@simulatorlife/autodev-core";

import { playtestEvidenceLocatorInputSchema } from "../src/playtesting/evidence-locator-input-schema.ts";

const evidenceLocatorInputSchema = playtestEvidenceLocatorInputSchema;

/**
MCP input schema for evidence locators in discovery reviews.
This schema composes Core's playtestEvidenceLocatorSchema while adding
input-specific constraints: strict unknown-key rejection and 256-character bounds
on the id and phaseId fields. The phaseId field requires a non-empty string when present.
*/
test("evidence locator input accepts all supported kinds", () => {
    for (const kind of PLAYTESTS_LOCATOR_KINDS) {
        const result = evidenceLocatorInputSchema.safeParse({
            kind,
            id: "valid-id"
        });
        assert.ok(result.success, `Failed to accept kind: ${kind}, errors: ${JSON.stringify(result.error?.issues)}`);
    }
});

test("evidence locator input rejects unsupported kinds", () => {
    const unsupportedKinds = ["invalid-kind", "episode-segment", "frame-ref", ""];
    for (const kind of unsupportedKinds) {
        const result = evidenceLocatorInputSchema.safeParse({
            kind,
            id: "valid-id"
        });
        assert.ok(!result.success, `Should reject kind: ${kind}`);
        assert.ok(result.error?.issues.some((issue) => issue.code === "invalid_value"));
    }
});

test("evidence locator input rejects empty id", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: ""
    });
    assert.ok(!result.success);
    assert.ok(result.error?.issues.some((issue) => issue.code === "too_small"));
});

test("evidence locator input rejects id exceeding 256 characters", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "a".repeat(257)
    });
    assert.ok(!result.success);
    assert.ok(result.error?.issues.some((issue) => issue.code === "too_big"));
});

test("evidence locator input accepts id at exact 256 character boundary", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "a".repeat(256)
    });
    assert.ok(result.success, `Should accept id at 256 chars, errors: ${JSON.stringify(result.error?.issues)}`);
});

test("evidence locator input rejects negative step, revision, frameIndex", () => {
    for (const field of ["step", "revision", "frameIndex"] as const) {
        const result = evidenceLocatorInputSchema.safeParse({
            kind: "episode",
            id: "valid-id",
            [field]: -1
        });
        assert.ok(!result.success, `Should reject negative ${field}`);
        assert.ok(result.error?.issues.some((issue) => issue.code === "too_small"));
    }
});

test("evidence locator input accepts non-negative integers for step, revision, frameIndex", () => {
    for (const field of ["step", "revision", "frameIndex"] as const) {
        for (const value of [0, 1, 100, 999_999]) {
            const result = evidenceLocatorInputSchema.safeParse({
                kind: "episode",
                id: "valid-id",
                [field]: value
            });
            assert.ok(result.success, `Should accept ${field}: ${value}`);
        }
    }
});

test("evidence locator input rejects non-integer step, revision, frameIndex", () => {
    for (const field of ["step", "revision", "frameIndex"] as const) {
        for (const value of [1.5, 1.1, NaN, Infinity]) {
            const result = evidenceLocatorInputSchema.safeParse({
                kind: "episode",
                id: "valid-id",
                [field]: value
            });
            assert.ok(!result.success, `Should reject non-integer ${field}: ${value}`);
        }
    }
});

test("evidence locator input rejects empty phaseId", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "valid-id",
        phaseId: ""
    });
    assert.ok(!result.success);
    assert.ok(result.error?.issues.some((issue) => issue.code === "too_small"));
});

test("evidence locator input rejects phaseId exceeding 256 characters", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "valid-id",
        phaseId: "phase-".repeat(50)
    });
    assert.ok(!result.success);
    assert.ok(result.error?.issues.some((issue) => issue.code === "too_big"));
});

test("evidence locator input accepts phaseId at exact 256 character boundary", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "valid-id",
        phaseId: "p".repeat(256)
    });
    assert.ok(result.success, `Should accept phaseId at 256 chars, errors: ${JSON.stringify(result.error?.issues)}`);
});

test("evidence locator input rejects unknown keys", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "valid-id",
        unknownField: "value"
    });
    assert.ok(!result.success, "Should reject unknown fields");
    assert.ok(result.error?.issues.some((issue) => issue.code === "unrecognized_keys"));
});

test("evidence locator input rejects multiple unknown keys", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "valid-id",
        extraField1: "value1",
        extraField2: "value2",
        extraField3: "value3"
    });
    assert.ok(!result.success, "Should reject multiple unknown fields");
    assert.ok(result.error?.issues.some((issue) => issue.code === "unrecognized_keys"));
});

test("evidence locator input accepts minimal valid locator", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "episode",
        id: "minimal-id"
    });
    assert.ok(result.success, `Minimal locator should be valid, errors: ${JSON.stringify(result.error?.issues)}`);
});

test("evidence locator input accepts fully populated valid locator", () => {
    const result = evidenceLocatorInputSchema.safeParse({
        kind: "replay-segment",
        id: "full-id",
        step: 42,
        revision: 1,
        frameIndex: 10,
        phaseId: "setup-phase"
    });
    assert.ok(result.success, `Full locator should be valid, errors: ${JSON.stringify(result.error?.issues)}`);
});

test("evidence locator input accepts the Core locator shape", () => {
    const value = { kind: "episode", id: "test-id" };
    assert.equal(playtestEvidenceLocatorSchema.safeParse(value).success, true);
    assert.equal(playtestEvidenceLocatorInputSchema.safeParse(value).success, true);
});

test("evidence locator input rejects malformed values from Core contract", () => {
    // Values that violate Core's contracts should be rejected
    const testCases = [
        { kind: "episode", id: "valid", step: "not-a-number" },
        { kind: "episode", id: "valid", revision: false },
        { kind: "episode", id: "valid", frameIndex: "0" },
        { kind: "episode", id: "valid", phaseId: null },
        { kind: "episode", id: "valid", phaseId: 123 }
    ];
    for (const testCase of testCases) {
        const result = evidenceLocatorInputSchema.safeParse(testCase);
        assert.ok(!result.success, `Should reject malformed value: ${JSON.stringify(testCase)}`);
    }
});
