/**
The canonical finding schema states the shape every layer reads: the evidence
locators are Core's canonical locator contract, and the finding identity is
Core's canonical identity schema, so a finding carries exactly the rules the
Data layer stores and the Control API review contract enforces.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { playtestFindingSchema } from "../src/playtesting/artifact-schemas.ts";
import { playtestFindingIdentity, PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH } from "../src/playtesting/finding-identity.ts";
import { type PlaytestFinding } from "../src/playtesting/types.ts";

const WORKSPACE_ID = "owner/output-schema-fixture";

function finding(): PlaytestFinding {
    return {
        identity: playtestFindingIdentity(WORKSPACE_ID, { kind: "console-error", text: "The page logged a console error." }),
        fingerprint: "a".repeat(64),
        findingId: "finding-1",
        version: 1,
        title: "Console error",
        description: "The page logged a console error after a click.",
        symptom: { kind: "console-error", text: "The page logged a console error after a click." },
        severity: "major",
        investigationStatus: "new",
        verificationStage: "not-yet-validated",
        evidenceStatus: "reproducible",
        affectedEpisodes: 5,
        totalEligibleEpisodes: 100,
        affectedOpportunities: null,
        totalEligibleOpportunities: null,
        affectedCohorts: ["novice"],
        evidenceRefs: [{ kind: "episode", id: "episode-17", step: 23 }],
        issueRefs: [],
        lastVerifiedBuild: null,
        nextReviewAt: null
    };
}

function findingWithEvidenceReferences(evidenceReferences: readonly unknown[]): unknown {
    return { ...finding(), evidenceRefs: evidenceReferences };
}

test("the finding schema accepts the evidence locators Core accepts", () => {
    assert.equal(playtestFindingSchema.safeParse(finding()).success, true);
    assert.equal(
        playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "frame", id: "frame-3", frameIndex: 0, step: 4 }])).success,
        true
    );
    assert.equal(
        playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "event", id: "evt-1", revision: 2, phaseId: "boot" }])).success,
        true
    );
});

test("the finding schema refuses the evidence locators Core refuses", () => {
    // A locator kind outside Core's vocabulary.
    assert.equal(playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "not-a-kind", id: "x" }])).success, false);
    // An empty locator id.
    assert.equal(playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "episode", id: "" }])).success, false);
    // A negative step.
    assert.equal(playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "episode", id: "episode-17", step: -1 }])).success, false);
    // An empty phase id: Core's locator contract requires a non-empty phase when one is present.
    assert.equal(playtestFindingSchema.safeParse(findingWithEvidenceReferences([{ kind: "event", id: "evt-1", phaseId: "" }])).success, false);
});

test("the finding schema reads Core's canonical identity", () => {
    // The identity a finding carries is Core's identity, so the schema refuses
    // what Core refuses: a workspace that is not owner/repository, a symptom
    // class outside the vocabulary, a field that is not part of the identity,
    // and a signature that is empty or longer than the cap.
    const identity = finding().identity;
    assert.equal(playtestFindingSchema.safeParse(finding()).success, true);
    assert.equal(playtestFindingSchema.safeParse({ ...finding(), identity: { ...identity, workspaceId: "not-a-workspace" } }).success, false);
    assert.equal(playtestFindingSchema.safeParse({ ...finding(), identity: { ...identity, symptomClass: "softlock" } }).success, false);
    assert.equal(playtestFindingSchema.safeParse({ ...finding(), identity: { ...identity, buildSha: "a".repeat(40) } }).success, false);
    assert.equal(playtestFindingSchema.safeParse({ ...finding(), identity: { ...identity, signature: "" } }).success, false);
    assert.equal(
        playtestFindingSchema.safeParse({
            ...finding(),
            identity: { ...identity, signature: "x".repeat(PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH + 1) }
        }).success,
        false
    );
});
