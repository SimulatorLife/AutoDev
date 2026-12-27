/**
Zod schemas for the launch request and the launch identity evidence records.
The types and URL rules live in `launch-request.ts` so browser bundles can
use them without loading Zod.
*/
import { z } from "zod";

import { workspacePlaytestingLimitsSchema } from "../workspaces/playtesting-grant.ts";
import { playtestReproductionSymptomSchema } from "./episode-observations.ts";
import {
    isPlaytestLaunchOrigin,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    PLAYTEST_PERSONAS,
    type PlaytestGrantReference,
    type PlaytestLaunchRequest,
    type PlaytestLaunchSource,
    playtestLaunchUrlOrigin,
    type PlaytestRecordedLaunchSource
} from "./launch-request.ts";

const commitSourceSchema = z.strictObject({ kind: z.literal("commit") });
const workingTreeSourceSchema = z.strictObject({ kind: z.literal("working-tree") });

export const playtestLaunchSourceSchema = z.discriminatedUnion("kind", [
    commitSourceSchema,
    workingTreeSourceSchema,
    z.strictObject({
        kind: z.literal("url"),
        url: z.string().refine((value) => playtestLaunchUrlOrigin(value) !== null, {
            error: "A playtest URL must be canonical, HTTPS or loopback HTTP, and carry no credentials, query or fragment."
        })
    })
]) satisfies z.ZodType<PlaytestLaunchSource>;

export const playtestRecordedLaunchSourceSchema = z.discriminatedUnion("kind", [
    commitSourceSchema,
    workingTreeSourceSchema,
    z.strictObject({ kind: z.literal("url"), origin: z.string().refine(isPlaytestLaunchOrigin) })
]) satisfies z.ZodType<PlaytestRecordedLaunchSource>;

export const playtestGrantReferenceSchema = z.strictObject({
    grantId: z.string().trim().min(1).max(128),
    revision: z.number().int().positive()
}) satisfies z.ZodType<PlaytestGrantReference>;

const reproductionSourceSchema = z.strictObject({ batchId: z.string().min(1).max(256), episodeId: z.string().min(1).max(256) });

const playtestReproductionRequestSchema = z.strictObject({ source: reproductionSourceSchema, symptom: playtestReproductionSymptomSchema });

export const playtestLaunchRequestSchema = z.strictObject({
    schema: z.literal(PLAYTEST_LAUNCH_REQUEST_SCHEMA),
    workspaceId: z.string().regex(/^[^/\\\s]+\/[^/\\\s]+$/u),
    requestId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u),
    capabilityRevision: z.string().regex(/^[a-f\d]{64}$/u),
    launchSource: playtestLaunchSourceSchema,
    persona: z.enum(PLAYTEST_PERSONAS),
    areasOfFocus: z.string().max(2000).nullable(),
    limits: workspacePlaytestingLimitsSchema,
    reproduction: playtestReproductionRequestSchema.nullable()
}) satisfies z.ZodType<PlaytestLaunchRequest>;
