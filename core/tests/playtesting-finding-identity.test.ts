import assert from "node:assert/strict";
import test from "node:test";

import {
    assertPlaytestFindingIdentity,
    isPlaytestFindingId,
    type PlaytestEpisode,
    type PlaytestFinding,
    playtestFindingFromReproduction,
    playtestFindingIdentity,
    playtestFindingIdentityHashInput,
    playtestFindingIdentitySchema,
    playtestFindingIdFromFingerprint,
    playtestFindingRefusal,
    playtestIssueDraft,
    playtestIssueDraftRefusal,
    type PlaytestReproduction,
    type PlaytestReproductionSymptom,
    PLAYTESTS_FINDING_IDENTITY_EXCLUDED_FIELDS,
    PLAYTESTS_FINDING_IDENTITY_SCHEMA,
    PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH,
    PLAYTESTS_ISSUE_DRAFT_SCHEMA
} from "../src/playtesting/index.ts";
import { sha256 } from "./support/hash.ts";

/**
Finding identity and creation (measurement contract §9): a finding is the
workspace, the symptom class and the normalized shape of the evidence; build,
batch, persona and run IDs are provenance.
*/

const WORKSPACE = "fixture/lantern-keeper";

function fingerprintOf(symptom: PlaytestReproductionSymptom, workspaceId = WORKSPACE): string {
    return sha256(playtestFindingIdentityHashInput(playtestFindingIdentity(workspaceId, symptom)));
}

test("an identity carries only the schema, workspace, symptom class and signature", () => {
    const identity = playtestFindingIdentity(WORKSPACE, { kind: "page-error", text: "lantern is undefined" });
    assert.deepEqual(identity, {
        identitySchema: PLAYTESTS_FINDING_IDENTITY_SCHEMA,
        workspaceId: WORKSPACE,
        symptomClass: "page-error",
        signature: "lantern is undefined"
    });
    for (const excluded of PLAYTESTS_FINDING_IDENTITY_EXCLUDED_FIELDS) assert.ok(!Object.hasOwn(identity, excluded), excluded);
    assert.doesNotThrow(() => assertPlaytestFindingIdentity(identity));
    assert.throws(() => assertPlaytestFindingIdentity({ ...identity, buildSha: "a".repeat(40) }), /exactly the identity/u);
    assert.throws(() => assertPlaytestFindingIdentity({ ...identity, symptomClass: "softlock" }), /exactly the identity/u);
});

test("the canonical identity schema is the only reader of an identity's shape", () => {
    const identity = playtestFindingIdentity(WORKSPACE, { kind: "page-error", text: "lantern is undefined" });
    assert.equal(playtestFindingIdentitySchema.safeParse(identity).success, true);

    // An identity is exactly four fields: a field that is not one of them and
    // a field that is missing are both refused.
    assert.equal(playtestFindingIdentitySchema.safeParse({ ...identity, buildSha: "a".repeat(40) }).success, false);
    assert.equal(
        playtestFindingIdentitySchema.safeParse({
            identitySchema: identity.identitySchema,
            workspaceId: identity.workspaceId,
            symptomClass: identity.symptomClass
        }).success,
        false
    );
    // Another version of the identity schema, a workspace that is not
    // owner/repository, and a symptom class outside the vocabulary.
    assert.equal(playtestFindingIdentitySchema.safeParse({ ...identity, identitySchema: "autodev-playtest-finding-identity-v2" }).success, false);
    assert.equal(playtestFindingIdentitySchema.safeParse({ ...identity, workspaceId: "not-a-workspace" }).success, false);
    assert.equal(playtestFindingIdentitySchema.safeParse({ ...identity, symptomClass: "softlock" }).success, false);
    // A signature that is empty, and one that is longer than the cap.
    assert.equal(playtestFindingIdentitySchema.safeParse({ ...identity, signature: "" }).success, false);
    assert.equal(
        playtestFindingIdentitySchema.safeParse({ ...identity, signature: "x".repeat(PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH + 1) }).success,
        false
    );
    assert.equal(
        playtestFindingIdentitySchema.safeParse({ ...identity, signature: "x".repeat(PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH) }).success,
        true
    );

    // The validator reads that same schema, so it refuses the same values and
    // says the same thing when it refuses one.
    assert.doesNotThrow(() => assertPlaytestFindingIdentity(identity));
    assert.throws(() => assertPlaytestFindingIdentity({ ...identity, workspaceId: "not-a-workspace" }), /exactly the identity/u);
    assert.throws(
        () => assertPlaytestFindingIdentity({ ...identity, signature: "x".repeat(PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH + 1) }),
        /exactly the identity/u
    );
});

test("the canonical hash input does not depend on key order", () => {
    const identity = playtestFindingIdentity(WORKSPACE, { kind: "console-error", text: "x" });
    const reordered = {
        signature: identity.signature,
        symptomClass: identity.symptomClass,
        workspaceId: identity.workspaceId,
        identitySchema: identity.identitySchema
    };
    assert.equal(playtestFindingIdentityHashInput(identity), playtestFindingIdentityHashInput(reordered));
});

test("one error message sighted with different numbers, addresses and case is one finding", () => {
    const first = fingerprintOf({ kind: "page-error", text: "TypeError: lantern 12 is undefined at http://127.0.0.1:5173/src/main.js:40:7" });
    const again = fingerprintOf({ kind: "page-error", text: "typeerror:  Lantern 3 is undefined at http://127.0.0.1:61022/src/main.js:41:9" });
    assert.equal(first, again);
    assert.equal(
        playtestFindingIdentity(WORKSPACE, { kind: "page-error", text: "Failed to load chunk 0x3fa9bc12ee" }).signature,
        "failed to load chunk <hex>"
    );
});

test("a different message, symptom class or workspace is a different finding", () => {
    const base = fingerprintOf({ kind: "page-error", text: "lantern is undefined" });
    assert.notEqual(base, fingerprintOf({ kind: "page-error", text: "comet is undefined" }));
    assert.notEqual(base, fingerprintOf({ kind: "console-error", text: "lantern is undefined" }));
    assert.notEqual(base, fingerprintOf({ kind: "page-error", text: "lantern is undefined" }, "fixture/comet-drift"));
});

test("a failed request is its method, host and path shape, and its status", () => {
    const signature = (url: string, status: number | null) =>
        playtestFindingIdentity(WORKSPACE, { kind: "failed-request", method: "get", url, status }).signature;
    assert.equal(signature("http://127.0.0.1:5173/levels/12/tiles.png", 404), "GET 127.0.0.1/levels/<id>/tiles.png 404");
    assert.equal(signature("http://127.0.0.1:6001/levels/7/tiles.png", 404), "GET 127.0.0.1/levels/<id>/tiles.png 404");
    assert.equal(signature("http://127.0.0.1:5173/save", null), "GET 127.0.0.1/save no-response");
    assert.notEqual(signature("http://127.0.0.1:5173/save", 500), signature("http://127.0.0.1:5173/save", 503));
});

test("a failed launch is identified by how it ended", () => {
    assert.equal(playtestFindingIdentity(WORKSPACE, { kind: "launch-failure", result: "launch-not-found" }).signature, "launch-not-found");
    assert.throws(() => playtestFindingIdentity("not-a-workspace", { kind: "launch-failure", result: "launch-failed" }), /workspace/u);
});

test("finding IDs use the full lowercase fingerprint and reject aliases or truncated hashes", () => {
    const fingerprint = fingerprintOf({ kind: "page-error", text: "x" });
    const id = playtestFindingIdFromFingerprint(fingerprint);
    assert.equal(id, "finding-" + fingerprint);
    assert.ok(isPlaytestFindingId(id));
    assert.ok(!isPlaytestFindingId("finding-" + fingerprint.slice(0, 12)));
    assert.ok(!isPlaytestFindingId("finding-" + fingerprint.toUpperCase()));
    assert.throws(() => playtestFindingIdFromFingerprint(fingerprint.slice(1)), /SHA-256/u);
});

const SYMPTOM = { kind: "page-error", text: "lantern is undefined" } as const;

function reproduced(
    episodeId: string,
    outcome: PlaytestReproduction["outcome"] = "reproduced"
): Pick<PlaytestEpisode, "episodeId" | "identity" | "reproduction"> {
    return {
        episodeId,
        identity: { workspaceId: WORKSPACE } as PlaytestEpisode["identity"],
        reproduction: {
            schema: "autodev-playtest-reproduction-v1",
            source: { batchId: "batch-1", episodeId: "episode-source" },
            symptom: SYMPTOM,
            conditions: outcome === "not-comparable" ? "changed" : "matched",
            outcome,
            replayedCalls: 6,
            admittedCalls: 6
        }
    };
}

test("only a reproduction that showed its symptom on matched conditions becomes a finding", () => {
    assert.equal(playtestFindingRefusal(reproduced("episode-replay")), null);
    assert.match(playtestFindingRefusal({ ...reproduced("episode-play"), reproduction: null }) ?? "", /reproduction episode/u);
    assert.match(playtestFindingRefusal(reproduced("episode-replay", "not-reproduced")) ?? "", /not-reproduced/u);
    assert.match(playtestFindingRefusal(reproduced("episode-replay", "not-comparable")) ?? "", /not-comparable/u);
    assert.throws(() => playtestFindingFromReproduction({ episode: reproduced("e", "not-reproduced"), fingerprint: "a".repeat(64), previous: null }));
});

test("a reproduced episode creates a reproducible finding citing the source and the reproduction", () => {
    const fingerprint = fingerprintOf(SYMPTOM);
    const finding = playtestFindingFromReproduction({ episode: reproduced("episode-replay"), fingerprint, previous: null });
    assert.equal(finding.findingId, "finding-" + fingerprint);
    assert.equal(finding.version, 1);
    assert.deepEqual(finding.identity, playtestFindingIdentity(WORKSPACE, SYMPTOM));
    assert.deepEqual(finding.symptom, SYMPTOM);
    assert.equal(finding.title, "Uncaught page error: lantern is undefined");
    assert.equal(finding.severity, "major");
    assert.equal(finding.evidenceStatus, "reproducible");
    assert.equal(finding.investigationStatus, "new");
    assert.equal(finding.verificationStage, "not-yet-validated");
    assert.equal(finding.affectedEpisodes, null, "exposure nobody measured is unknown, not zero");
    assert.deepEqual(finding.evidenceRefs, [
        { kind: "episode", id: "episode-source" },
        { kind: "episode", id: "episode-replay" }
    ]);
});

test("a later reproduction appends a revision with the evidence unioned and reopens a closed investigation", () => {
    const fingerprint = fingerprintOf(SYMPTOM);
    const first = playtestFindingFromReproduction({ episode: reproduced("episode-replay"), fingerprint, previous: null });
    const closed: PlaytestFinding = { ...first, investigationStatus: "closed", evidenceStatus: "refuted" };
    const second = playtestFindingFromReproduction({ episode: reproduced("episode-replay-2"), fingerprint, previous: closed });
    assert.equal(second.version, 2);
    assert.equal(second.findingId, first.findingId);
    assert.equal(second.evidenceStatus, "reproducible");
    assert.equal(second.investigationStatus, "new");
    assert.deepEqual(
        second.evidenceRefs.map((reference) => reference.id),
        ["episode-source", "episode-replay", "episode-replay-2"]
    );
    const testing: PlaytestFinding = { ...first, investigationStatus: "testing" };
    assert.equal(
        playtestFindingFromReproduction({ episode: reproduced("episode-replay-3"), fingerprint, previous: testing }).investigationStatus,
        "testing"
    );
    assert.equal(
        playtestFindingFromReproduction({ episode: reproduced("episode-replay"), fingerprint, previous: testing }),
        testing,
        "a reproduction the finding already cites is not a new sighting"
    );
    assert.throws(
        () => playtestFindingFromReproduction({ episode: reproduced("e"), fingerprint: "b".repeat(64), previous: first }),
        /another finding/u
    );
});

function reviewGrant(issueReporting: "off" | "review", revokedAt: string | null = null) {
    return { workspaceId: WORKSPACE, revokedAt, issueReporting };
}

test("a finding is drafted as an issue only under a grant in force that reports for review", () => {
    const finding = playtestFindingFromReproduction({ episode: reproduced("episode-replay"), fingerprint: fingerprintOf(SYMPTOM), previous: null });
    assert.equal(playtestIssueDraftRefusal(reviewGrant("review"), finding), null);
    assert.match(playtestIssueDraftRefusal(reviewGrant("off"), finding) ?? "", /Issue reporting is off/u);
    assert.match(playtestIssueDraftRefusal(reviewGrant("review", "2026-12-27T00:00:00.000Z"), finding) ?? "", /revoked/u);
    assert.match(playtestIssueDraftRefusal(null, finding) ?? "", /no Playtesting grant/u);
    assert.equal(playtestIssueDraftRefusal(reviewGrant("review"), { ...finding, evidenceStatus: "corroborated" }), null);
    for (const evidenceStatus of ["hypothesis", "refuted", "insufficient"] as const) {
        assert.match(playtestIssueDraftRefusal(reviewGrant("review"), { ...finding, evidenceStatus }) ?? "", new RegExp(evidenceStatus, "u"));
    }
    assert.throws(() => playtestIssueDraftRefusal({ ...reviewGrant("review"), workspaceId: "fixture/other" }, finding), /another workspace/u);
});

test("an issue draft states the symptom, its evidence and the build each cited episode played", () => {
    const finding = playtestFindingFromReproduction({ episode: reproduced("episode-replay"), fingerprint: fingerprintOf(SYMPTOM), previous: null });
    const snapshot = {
        source: "working-tree",
        commit: "c".repeat(40),
        dirty: true,
        contentDigest: "d".repeat(64),
        fileCount: 3,
        bytes: 10,
        omittedCount: 0
    } as const;
    const draft = playtestIssueDraft(finding, [
        { episodeId: "episode-source", launchSource: { kind: "working-tree" }, launchReceipt: { snapshot } as PlaytestEpisode["launchReceipt"] }
    ]);
    assert.equal(draft.schema, PLAYTESTS_ISSUE_DRAFT_SCHEMA);
    assert.equal(draft.workspaceId, WORKSPACE);
    assert.equal(draft.findingId, finding.findingId);
    assert.equal(draft.findingVersion, 1);
    assert.equal(draft.title, finding.title);
    assert.match(draft.body, /Symptom class: page-error/u);
    assert.match(draft.body, /Signature: `lantern is undefined`/u);
    assert.match(draft.body, /Evidence: reproducible/u);
    assert.match(draft.body, /Episode `episode-source`: the working tree on HEAD c{40} with uncommitted changes \(snapshot d{12}\)/u);
    assert.match(draft.body, /Episode `episode-replay`: build not readable/u, "a cited episode Runtime could not read is listed without its build");
    assert.match(draft.body, /does not show the symptom is fixed/u);
});
