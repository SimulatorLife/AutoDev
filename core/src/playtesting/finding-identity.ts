/**
Stable `PlaytestFinding` identity, and findings created from reproduced
episodes (docs/playtesting-measurement-contract.md §9).

A finding's identity is the workspace, the symptom class and a normalized
signature of the evidence that showed it -- here, the shape of the error
message, the request that failed or the way the launch ended, exactly as the
episode's Runtime record shows it. Build, batch, model, persona and run IDs
are provenance, not identity: two sightings of one symptom on different builds
or by different personas are the same finding.

Runtime derives the identity from persisted evidence; no caller supplies one.
Its only input is a symptom an episode's own record shows
(`playtestEpisodeSymptoms`), so there is no field slot through which an
excluded provenance value could enter it.

This module builds and canonically serializes the identity. Runtime computes
the SHA-256 fingerprint over the canonical JSON it returns.

A suspected defect becomes a finding only when a separate reproduction episode
showed the same symptom on the same snapshot. Its evidence is the source
episode and every reproduction episode that showed it. A later reproduction of
the same symptom appends a revision with the evidence unioned; it never forks a
second finding. Severity follows the symptom's class, in the order §9 gives:
a game that cannot start is blocking harm, an uncaught page error is major
harm, a console error or failed request is minor friction until someone shows
more. Nothing here is a model's judgement.

A finding the evidence supports can be drafted as a GitHub issue for an
operator to review, when the workspace's Playtesting grant reports issues for
review. The draft is text an operator reads, edits and files; nothing here or
in Runtime files, edits or reopens an issue.
*/

import { z } from "zod";

import type { WorkspacePlaytestingGrant } from "../workspaces/playtesting-grant-contract.ts";
import type { PlaytestEpisode } from "./artifacts.ts";
import { canonicalPlaytestJson } from "./canonical-json.ts";
import type { PlaytestReproductionSymptom } from "./episode-observations.ts";
import type { PlaytestEvidenceLocator } from "./evidence-locator.ts";
import type { PlaytestFinding, PlaytestFindingEvidenceStatus, PlaytestSeverity } from "./types.ts";

/**
Bumping this constant deliberately invalidates every prior fingerprint; it is
part of the hashed payload, not a free-standing version field callers can set.
*/
export const PLAYTESTS_FINDING_IDENTITY_SCHEMA = "autodev-playtest-finding-identity-v3" as const;

/**
The symptom classes a finding can carry: the visible-play symptoms an episode's
Runtime record shows and a reproduction can look for again.
*/
export const PLAYTESTS_FINDING_SYMPTOM_CLASSES = [
    "launch-failure",
    "page-error",
    "console-error",
    "failed-request"
] as const satisfies readonly PlaytestReproductionSymptom["kind"][];

/**
Canonical public ID namespace for a SHA-256 finding fingerprint.
*/
export const PLAYTESTS_FINDING_ID_PREFIX = "finding-" as const;
const FINDING_FINGERPRINT_PATTERN = /^[a-f\d]{64}$/u;

/**
Build the only supported persisted finding ID from a canonical digest.
*/
export function playtestFindingIdFromFingerprint(fingerprint: string): string {
    if (!FINDING_FINGERPRINT_PATTERN.test(fingerprint)) {
        throw new TypeError("Finding fingerprint must be a lowercase SHA-256 digest.");
    }
    return PLAYTESTS_FINDING_ID_PREFIX + fingerprint;
}

/**
Whether a value is a canonical full-hash finding ID.
*/
export function isPlaytestFindingId(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.startsWith(PLAYTESTS_FINDING_ID_PREFIX) &&
        FINDING_FINGERPRINT_PATTERN.test(value.slice(PLAYTESTS_FINDING_ID_PREFIX.length))
    );
}

/**
Provenance the measurement contract keeps out of a finding's identity. Listed
for documentation and test enumeration only: the identity has no field slot
for any of them.
*/
export const PLAYTESTS_FINDING_IDENTITY_EXCLUDED_FIELDS = [
    "batchId",
    "episodeId",
    "runId",
    "buildSha",
    "modelId",
    "persona",
    "generatedAt",
    "timestamp",
    "notes",
    "description"
] as const;

/**
The longest normalized signature an identity may carry.
*/
export const PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH = 500;
const WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;

/**
The canonical schema of a finding's identity: exactly the identity schema, the
workspace, the symptom class and the signature, and nothing else.

Core owns these rules. The Data layer reads a stored identity with this
schema, the Control API publishes one with it, and Runtime returns one with
it, so an identity is read the same way everywhere it is written.
*/
export const playtestFindingIdentitySchema = z.strictObject({
    identitySchema: z.literal(PLAYTESTS_FINDING_IDENTITY_SCHEMA),
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    symptomClass: z.enum(PLAYTESTS_FINDING_SYMPTOM_CLASSES),
    /**
  The normalized shape of the evidence: an error message with its numbers,
  addresses and long hexadecimal runs masked; a request's method, path shape
  and status; or the launch result.
  */
    signature: z.string().min(1).max(PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH)
});

/**
The frozen, canonically-serializable identity Runtime hashes with SHA-256.
*/
export type PlaytestFindingIdentity = z.infer<typeof playtestFindingIdentitySchema>;

/**
The symptom class an identity carries.
*/
export type PlaytestFindingSymptomClass = PlaytestFindingIdentity["symptomClass"];

/**
A URL inside message text: a scheme, then everything up to a space, quote or
bracket. The scheme's characters and the rest are disjoint classes, so the
match is linear.
*/
const URL_IN_TEXT = /\b[a-z][\w+.-]*:\/\/[^\s'"`()<>]+/gu;
const HEX_RUN = /\b(?:0x)?[a-f\d]{8,}\b/gu;
const NUMBER = /\d+/gu;
const WHITESPACE_RUN = /\s+/gu;
const QUERY_OR_FRAGMENT = /[?#]/u;
const ID_SEGMENT = /^(?:\d+|[a-f\d]{8,}|[a-f\d-]{36})$/u;

/**
Mask the parts of a message that vary between sightings of one defect --
addresses, long hexadecimal runs and numbers -- and collapse whitespace and
case, so the remaining text is the message's shape.
*/
function messageShape(text: string): string {
    return text
        .normalize("NFKC")
        .toLowerCase()
        .replaceAll(URL_IN_TEXT, "<url>")
        .replaceAll(HEX_RUN, "<hex>")
        .replaceAll(NUMBER, "<n>")
        .replaceAll(WHITESPACE_RUN, " ")
        .trim()
        .slice(0, PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH);
}

/**
A request URL's path with numeric and hexadecimal segments masked, without
its origin's port, query or fragment.
*/
function requestPathShape(url: string): string {
    let pathname: string;
    try {
        const parsed = new URL(url);
        pathname = parsed.hostname + parsed.pathname;
    } catch {
        pathname = url.split(QUERY_OR_FRAGMENT, 1)[0] ?? url;
    }
    return pathname
        .normalize("NFKC")
        .toLowerCase()
        .split("/")
        .map((segment) => (ID_SEGMENT.test(segment) ? "<id>" : segment))
        .join("/")
        .slice(0, PLAYTESTS_FINDING_MAX_SIGNATURE_LENGTH);
}

/**
The normalized signature of one recorded symptom.
*/
export function playtestFindingSignature(symptom: PlaytestReproductionSymptom): string {
    switch (symptom.kind) {
        case "launch-failure": {
            return symptom.result;
        }
        case "failed-request": {
            return `${symptom.method.toUpperCase()} ${requestPathShape(symptom.url)} ${symptom.status === null ? "no-response" : String(symptom.status)}`;
        }
        default: {
            return messageShape(symptom.text);
        }
    }
}

/**
The identity of the finding a recorded symptom belongs to.
*/
export function playtestFindingIdentity(workspaceId: string, symptom: PlaytestReproductionSymptom): PlaytestFindingIdentity {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new TypeError("Finding identity workspaceId must be a canonical owner/repository workspace id.");
    }
    const signature = playtestFindingSignature(symptom);
    if (signature.length === 0) {
        throw new TypeError("Finding identity signature must not be empty.");
    }
    return { identitySchema: PLAYTESTS_FINDING_IDENTITY_SCHEMA, workspaceId, symptomClass: symptom.kind, signature };
}

/**
Validate a stored identity: exactly the identity fields, nothing else.

The canonical schema is the only reader of an identity's shape, so a stored
identity is refused for exactly the reasons the schema refuses one.
*/
export function assertPlaytestFindingIdentity(value: unknown): asserts value is PlaytestFindingIdentity {
    if (!playtestFindingIdentitySchema.safeParse(value).success) {
        throw new TypeError("Finding identity must carry exactly the identity schema, workspace, symptom class and signature.");
    }
}

/**
Canonical, key-order-independent JSON for an identity. Runtime hashes this
string with SHA-256 to produce the finding fingerprint.
*/
export function playtestFindingIdentityHashInput(identity: PlaytestFindingIdentity): string {
    return canonicalPlaytestJson(identity);
}

const SYMPTOM_SEVERITY: Readonly<Record<PlaytestReproductionSymptom["kind"], PlaytestSeverity>> = {
    "launch-failure": "catastrophic",
    "page-error": "major",
    "console-error": "minor",
    "failed-request": "minor"
};

const TITLE_TEXT_LENGTH = 120;

function clip(text: string): string {
    return text.length > TITLE_TEXT_LENGTH ? text.slice(0, TITLE_TEXT_LENGTH - 1) + "…" : text;
}

/**
A deterministic one-line title for a symptom, and the sentence that says what
the record showed.
*/
function symptomText(symptom: PlaytestReproductionSymptom): { readonly title: string; readonly description: string } {
    switch (symptom.kind) {
        case "launch-failure": {
            return { title: `The game does not start (${symptom.result})`, description: `The launch ended ${symptom.result}.` };
        }
        case "failed-request": {
            return {
                title: `Request fails: ${symptom.method} ${clip(symptom.url)} (${symptom.status === null ? "no response" : String(symptom.status)})`,
                description: `${symptom.method} ${symptom.url} ${symptom.status === null ? "received no response" : `answered ${String(symptom.status)}`}.`
            };
        }
        default: {
            const prefix = symptom.kind === "page-error" ? "Uncaught page error" : "Console error";
            return { title: `${prefix}: ${clip(symptom.text)}`, description: `The page recorded: ${symptom.text}` };
        }
    }
}

/**
Episodes a finding cites, in first-cited order, each once.
*/
function unionEpisodeReferences(previous: readonly PlaytestEvidenceLocator[], added: readonly string[]): readonly PlaytestEvidenceLocator[] {
    const references = [...previous];
    for (const episodeId of added) {
        if (references.every((reference) => reference.kind !== "episode" || reference.id !== episodeId))
            references.push({ kind: "episode", id: episodeId });
    }
    return references;
}

export type PlaytestReproducedFindingEpisode = Pick<PlaytestEpisode, "episodeId" | "identity" | "reproduction">;

/**
Why an episode cannot become a finding, or null when it can.
*/
export function playtestFindingRefusal(episode: PlaytestReproducedFindingEpisode): string | null {
    if (episode.reproduction === null) return "Only a reproduction episode can become a finding.";
    if (episode.reproduction.outcome !== "reproduced") {
        return `The reproduction did not show the symptom on matched conditions (${episode.reproduction.outcome}).`;
    }
    return null;
}

/**
The identity of the finding a reproduced episode supports.
*/
export function playtestReproducedFindingIdentity(episode: PlaytestReproducedFindingEpisode): PlaytestFindingIdentity {
    const refusal = playtestFindingRefusal(episode);
    if (refusal !== null) throw new TypeError(refusal);
    return playtestFindingIdentity(episode.identity.workspaceId, episode.reproduction!.symptom);
}

/**
The next revision of the finding a reproduced episode supports: a new finding,
or the previous revision with this reproduction's evidence added. A
reproduction the previous revision already cites returns that revision
unchanged.

`fingerprint` is the SHA-256 of the identity's canonical JSON, computed by the
caller; `previous` is the latest stored revision with that fingerprint.
*/
export function playtestFindingFromReproduction(input: {
    readonly episode: PlaytestReproducedFindingEpisode;
    readonly fingerprint: string;
    readonly previous: PlaytestFinding | null;
}): PlaytestFinding {
    const { episode, previous } = input;
    const identity = playtestReproducedFindingIdentity(episode);
    const findingId = playtestFindingIdFromFingerprint(input.fingerprint);
    const reproduction = episode.reproduction!;
    const cited = [reproduction.source.episodeId, episode.episodeId];
    if (previous !== null) {
        if (previous.findingId !== findingId) throw new TypeError("The previous revision belongs to another finding.");
        // A reproduction the finding already cites adds nothing; asking again is not a new sighting.
        if (previous.evidenceRefs.some((reference) => reference.kind === "episode" && reference.id === episode.episodeId)) return previous;
        return {
            ...previous,
            version: previous.version + 1,
            // A refuted or insufficient finding that reproduced again is reproducible.
            evidenceStatus: "reproducible",
            // A reproduced recurrence reopens the internal investigation.
            investigationStatus: previous.investigationStatus === "closed" ? "new" : previous.investigationStatus,
            evidenceRefs: unionEpisodeReferences(previous.evidenceRefs, cited)
        };
    }
    const symptom = reproduction.symptom;
    const text = symptomText(symptom);
    return {
        identity,
        fingerprint: input.fingerprint,
        findingId,
        version: 1,
        title: text.title,
        description:
            text.description +
            ` Episode ${reproduction.source.episodeId} showed it, and reproduction episode ${episode.episodeId} showed it again on the same snapshot by replaying that episode's admitted calls.`,
        symptom,
        severity: SYMPTOM_SEVERITY[symptom.kind],
        investigationStatus: "new",
        verificationStage: "not-yet-validated",
        evidenceStatus: "reproducible",
        // Nobody measured how many eligible episodes show it, so exposure is unknown, not zero.
        affectedEpisodes: null,
        totalEligibleEpisodes: null,
        affectedOpportunities: null,
        totalEligibleOpportunities: null,
        affectedCohorts: [],
        evidenceRefs: unionEpisodeReferences([], cited),
        issueRefs: [],
        lastVerifiedBuild: null,
        nextReviewAt: null
    };
}

export const PLAYTESTS_ISSUE_DRAFT_SCHEMA = "autodev-playtest-issue-draft-v1" as const;

/**
The evidence statuses a finding is drafted as an issue with: shown again by a
reproduction, or corroborated independently. A hypothesis, a refuted claim and
one with too little evidence are not offered as issues.
*/
export const PLAYTESTS_ISSUE_DRAFT_EVIDENCE_STATUSES = ["reproducible", "corroborated"] as const satisfies readonly PlaytestFindingEvidenceStatus[];

/**
How many cited episodes a draft lists by name; the rest are counted.
*/
export const PLAYTESTS_ISSUE_DRAFT_MAX_LISTED_EPISODES = 16;

/**
A finding written as a GitHub issue for an operator to review before filing.
It is derived on request from the finding's latest revision and never stored.
*/
export interface PlaytestIssueDraft {
    readonly schema: typeof PLAYTESTS_ISSUE_DRAFT_SCHEMA;
    readonly workspaceId: string;
    readonly findingId: string;
    readonly findingVersion: number;
    readonly title: string;
    /**
  GitHub-flavoured Markdown.
  */
    readonly body: string;
}

/**
What a draft says about an episode it cites: which build it played.
*/
export type PlaytestIssueDraftEpisode = Pick<PlaytestEpisode, "episodeId" | "launchSource" | "launchReceipt">;

/**
Why a finding cannot be drafted as an issue under this grant, or null when it
can. Only a grant in force whose issue reporting is `review` allows a draft.
*/
export function playtestIssueDraftRefusal(
    grant: Pick<WorkspacePlaytestingGrant, "workspaceId" | "revokedAt" | "issueReporting"> | null,
    finding: Pick<PlaytestFinding, "identity" | "evidenceStatus">
): string | null {
    if (grant === null) return "This workspace has no Playtesting grant, so its findings are not drafted as issues.";
    if (grant.workspaceId !== finding.identity.workspaceId) throw new TypeError("The grant belongs to another workspace.");
    if (grant.revokedAt !== null) return "This workspace's Playtesting grant is revoked, so its findings are not drafted as issues.";
    if (grant.issueReporting !== "review") return "Issue reporting is off in this workspace's Playtesting grant.";
    if (!(PLAYTESTS_ISSUE_DRAFT_EVIDENCE_STATUSES as readonly string[]).includes(finding.evidenceStatus)) {
        return `A finding whose evidence is ${finding.evidenceStatus} is not drafted as an issue; only a reproducible or corroborated one is.`;
    }
    return null;
}

/**
The build an episode played, as an issue reader needs it.
*/
function episodeBuildText(episode: PlaytestIssueDraftEpisode): string {
    if (episode.launchSource.kind === "url") return `the running game at ${episode.launchSource.origin} (build not attested)`;
    const snapshot = episode.launchReceipt?.snapshot;
    if (snapshot === undefined) return `a ${episode.launchSource.kind} snapshot with no recorded receipt`;
    if (snapshot.source === "commit") return `commit ${snapshot.commit ?? "unknown"}`;
    const base = snapshot.commit === null ? "no commit" : `HEAD ${snapshot.commit}`;
    return `the working tree on ${base}${snapshot.dirty ? " with uncommitted changes" : ""} (snapshot ${snapshot.contentDigest.slice(0, 12)})`;
}

const SEVERITY_TEXT: Readonly<Record<PlaytestSeverity, string>> = {
    catastrophic: "Catastrophic: blocks play",
    major: "Major",
    minor: "Minor",
    informational: "Informational"
};

/**
The issue draft of a finding. `episodes` are the cited episodes Runtime could
read; a cited episode missing from it is listed without its build.
*/
export function playtestIssueDraft(finding: PlaytestFinding, episodes: readonly PlaytestIssueDraftEpisode[]): PlaytestIssueDraft {
    const byId = new Map(episodes.map((episode) => [episode.episodeId, episode]));
    const cited = finding.evidenceRefs.filter((reference) => reference.kind === "episode");
    const listed = cited.slice(0, PLAYTESTS_ISSUE_DRAFT_MAX_LISTED_EPISODES).map((reference) => {
        const episode = byId.get(reference.id);
        const step = reference.step === undefined ? "" : `, step ${String(reference.step)}`;
        return `- Episode \`${reference.id}\`${step}: ${episode === undefined ? "build not readable" : episodeBuildText(episode)}`;
    });
    const unlisted = cited.length - listed.length;
    const body = [
        "## What was observed",
        "",
        finding.description,
        "",
        `- Symptom class: ${finding.identity.symptomClass}`,
        `- Signature: \`${finding.identity.signature}\``,
        `- Severity: ${SEVERITY_TEXT[finding.severity]}`,
        `- Evidence: ${finding.evidenceStatus}`,
        "",
        "## Where it was seen",
        "",
        ...(listed.length === 0 ? ["No episode is cited."] : listed),
        ...(unlisted > 0 ? [`- and ${String(unlisted)} more episodes`] : []),
        "",
        "---",
        "",
        `Drafted by AutoDev Playtesting from finding \`${finding.findingId}\` (revision ${String(finding.version)}) for review before filing. Closing this issue does not show the symptom is fixed; a reproduction episode on the fixed build does.`
    ].join("\n");
    return {
        schema: PLAYTESTS_ISSUE_DRAFT_SCHEMA,
        workspaceId: finding.identity.workspaceId,
        findingId: finding.findingId,
        findingVersion: finding.version,
        title: finding.title,
        body
    };
}
