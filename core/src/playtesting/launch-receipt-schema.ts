/**
Zod schemas for launch candidates and the launch receipt. The types and the
cross-field rules live in `launch-receipt.ts`.
*/
import { z } from "zod";

import { hasControlCharacters } from "../shared/text-guards.ts";
import { WORKSPACE_PLAYTESTING_LIMITS_BOUNDS } from "../workspaces/playtesting-grant-contract.ts";
import {
    assertPlaytestLaunchReceipt,
    isPlaytestSnapshotPath,
    PLAYTEST_LAUNCH_FAILURE_REASONS,
    PLAYTEST_LAUNCH_RECEIPT_SCHEMA,
    PLAYTEST_LAUNCH_RESULTS,
    PLAYTEST_LAUNCH_STEP_KINDS,
    PLAYTEST_LAUNCH_STEP_OUTCOMES,
    PLAYTEST_LAUNCH_TIMEOUT_PHASES,
    PLAYTEST_PACKAGE_MANAGERS,
    type PlaytestConsideredLaunchCandidate,
    type PlaytestLaunchCandidate,
    type PlaytestLaunchConclusion,
    type PlaytestLaunchReceipt
} from "./launch-receipt.ts";

const MAX_CANDIDATES = 50;
const [, MAX_ATTEMPTS] = WORKSPACE_PLAYTESTING_LIMITS_BOUNDS.launchAttemptsPerEpisode;

const HTML_DOCUMENT_PATTERN = /\.html?$/iu;
const GIT_COMMIT_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/u;

const snapshotPathSchema = z.string().refine(isPlaytestSnapshotPath, { error: "A launch path must be relative to the snapshot." });
const scriptNameSchema = z
    .string()
    .min(1)
    .max(214)
    .refine((name) => !name.startsWith("-") && !hasControlCharacters(name), { error: "A script name cannot be an option." });
const explanationSchema = z.string().trim().min(1).max(2000);
const evidenceSchema = z.array(snapshotPathSchema).min(1).max(50).readonly();
const sha256Schema = z.string().regex(/^[a-f\d]{64}$/u);
const countSchema = z.number().int().nonnegative();
const timestampSchema = z.iso.datetime();

const staticBuildSchema = z.strictObject({ packagePath: snapshotPathSchema, install: z.boolean(), script: scriptNameSchema });

export const playtestLaunchCandidateSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("script"),
        packagePath: snapshotPathSchema,
        script: scriptNameSchema,
        install: z.boolean(),
        buildScript: scriptNameSchema.nullable()
    }),
    z.strictObject({
        kind: z.literal("static"),
        directory: snapshotPathSchema,
        entry: snapshotPathSchema.refine((entry) => HTML_DOCUMENT_PATTERN.test(entry), { error: "A static entry must be an HTML document." }),
        build: staticBuildSchema.nullable()
    })
]) satisfies z.ZodType<PlaytestLaunchCandidate>;

export const playtestConsideredLaunchCandidateSchema = z.strictObject({
    candidate: playtestLaunchCandidateSchema,
    reason: explanationSchema,
    evidence: evidenceSchema
}) satisfies z.ZodType<PlaytestConsideredLaunchCandidate>;

export const playtestLaunchConclusionSchema = z.strictObject({
    result: z.enum(["launch-not-found", "unsupported-platform"]),
    explanation: explanationSchema,
    evidence: evidenceSchema
}) satisfies z.ZodType<PlaytestLaunchConclusion>;

const attemptResultSchema = z.discriminatedUnion("status", [
    z.strictObject({
        status: z.literal("ready"),
        origin: z.string(),
        entryPath: z.string().regex(/^\//u).max(2048),
        addressSource: z.enum(["announced", "listening-socket", "runtime-file-server"]),
        httpStatus: z.number().int().min(200).max(299)
    }),
    z.strictObject({
        status: z.literal("launch-failed"),
        reason: z.enum(PLAYTEST_LAUNCH_FAILURE_REASONS),
        message: explanationSchema,
        exitStatus: z.number().int().nullable()
    }),
    z.strictObject({ status: z.literal("timeout"), phase: z.enum(PLAYTEST_LAUNCH_TIMEOUT_PHASES), message: explanationSchema })
]);

const logReferenceSchema = z.strictObject({
    logId: z.string().min(1).max(64),
    sha256: sha256Schema,
    bytes: countSchema,
    truncated: z.boolean()
});

const stepSchema = z.strictObject({
    kind: z.enum(PLAYTEST_LAUNCH_STEP_KINDS),
    packagePath: snapshotPathSchema,
    script: scriptNameSchema.nullable(),
    outcome: z.enum(PLAYTEST_LAUNCH_STEP_OUTCOMES),
    exitStatus: z.number().int().nullable(),
    durationMs: countSchema,
    log: logReferenceSchema
});

const snapshotSchema = z.strictObject({
    source: z.enum(["commit", "working-tree"]),
    commit: z.string().regex(GIT_COMMIT_PATTERN).nullable(),
    dirty: z.boolean(),
    contentDigest: sha256Schema,
    fileCount: countSchema,
    bytes: countSchema,
    omittedCount: countSchema
});

const packageManagerSchema = z.strictObject({
    name: z.enum(PLAYTEST_PACKAGE_MANAGERS),
    root: snapshotPathSchema,
    lockfile: snapshotPathSchema.nullable()
});

const attemptSchema = z.strictObject({
    ordinal: z.number().int().positive(),
    considered: playtestConsideredLaunchCandidateSchema,
    packageManager: packageManagerSchema.nullable(),
    steps: z.array(stepSchema).max(3).readonly(),
    result: attemptResultSchema,
    startedAt: timestampSchema,
    durationMs: countSchema
});

const listenConstraintSchema = z.strictObject({
    mechanism: z.literal("runtime-preload"),
    preloads: z.strictObject({ node: sha256Schema, python: sha256Schema }),
    rewrittenHosts: z.tuple([z.literal("unspecified"), z.literal("0.0.0.0"), z.literal("::"), z.literal("::0")]).readonly(),
    ipv4Loopback: z.literal("127.0.0.1"),
    ipv6Loopback: z.literal("::1"),
    backstop: z.literal("listens-beyond-loopback")
});

export const playtestLaunchReceiptSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_LAUNCH_RECEIPT_SCHEMA),
        snapshot: snapshotSchema,
        candidates: z.array(playtestConsideredLaunchCandidateSchema).max(MAX_CANDIDATES).readonly(),
        attemptLimit: z.number().int().min(1).max(MAX_ATTEMPTS),
        listenConstraint: listenConstraintSchema,
        attempts: z.array(attemptSchema).max(MAX_ATTEMPTS).readonly(),
        conclusion: playtestLaunchConclusionSchema.nullable(),
        result: z.enum(PLAYTEST_LAUNCH_RESULTS),
        startedAt: timestampSchema,
        durationMs: countSchema
    })
    .superRefine((receipt, context) => {
        try {
            assertPlaytestLaunchReceipt(receipt);
        } catch (error) {
            context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Launch receipt is invalid." });
        }
    })
    .readonly() satisfies z.ZodType<PlaytestLaunchReceipt>;
