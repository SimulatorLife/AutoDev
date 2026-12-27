/**
The qualification contract: one typed evidence record per checked capability,
one run that binds those records to the generation they were observed in, and
the read-only Control API response that publishes the last recorded run.

Qualification is the answer to "is this installed AutoDev actually able to
work end to end". It is not a second health check: the checks themselves live
next to the subsystems they observe, and this contract only says what their
verdicts look like, how they are bound to a generation, and how a consumer
reads them.

The vocabulary is closed because the difference between the words is the whole
point of the report:

- `passed` -- the capability was observed working.
- `failed` -- the capability was observed and it is broken.
- `blocked` -- the capability could not be observed because something
  upstream of it is missing or not answering. A blocked check is not a broken
  one, and it is not a passing one.
- `unsupported` -- this host has no supported native mechanism for the
  capability. Nothing is broken and nothing can be fixed here.
- `untested` -- no evidence was produced. The check did not run, or it ran
  without observing anything it could judge.

`failed` and `blocked` are separate because conflating them turns a missing
installation into a defect report, and `untested` is separate from `blocked`
because "I did not look" is not the same claim as "I looked and could not
see".
*/
import { z } from "zod";

import { canonicalTimestampSchema } from "./provider-model-discovery.ts";

/**
The contract revision the Runtime and the Console must agree on.
*/
export const CONTROL_API_QUALIFICATION_SCHEMA_ID = "autodev-control-qualification-v1" as const;

/**
The text limit shared by the journal contract and its producer.
*/
export const QUALIFICATION_DIAGNOSTIC_MAX_LENGTH = 2000;

/**
Every verdict a qualification check can carry.
*/
export const QUALIFICATION_STATUSES = ["passed", "failed", "blocked", "unsupported", "untested"] as const;

export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];

/**
The capabilities a qualification run covers.

The areas are the installed system's own boundaries rather than the layers of
one implementation, so a report names what an operator has to fix.
*/
export const QUALIFICATION_AREAS = [
    "runtime",
    "config",
    "gateway",
    "identity",
    "routing",
    "xacpx",
    "commands",
    "goals",
    "workspaces",
    "browser"
] as const;

export type QualificationArea = (typeof QUALIFICATION_AREAS)[number];

/**
One observed capability.
*/
export const qualificationEvidenceSchema = z
    .object({
        /**
    The check's stable identity. It is the key a resumed run reuses, so it
    names one capability rather than one moment of observing it.
        */
        id: z.string().min(1).max(128),
        area: z.enum(QUALIFICATION_AREAS),
        title: z.string().min(1).max(200),
        status: z.enum(QUALIFICATION_STATUSES),
        /**
    The runtime generation this observation is bound to. Evidence observed
    under one generation is not evidence about another.
        */
        generation: z.string().min(1).max(128),
        observedAt: canonicalTimestampSchema,
        detail: z.string().max(QUALIFICATION_DIAGNOSTIC_MAX_LENGTH).optional(),
        remediation: z.string().max(QUALIFICATION_DIAGNOSTIC_MAX_LENGTH).optional()
    })
    .readonly();

export type QualificationEvidence = z.infer<typeof qualificationEvidenceSchema>;

/**
How many checks carried each verdict.
*/
export const qualificationCountsSchema = z
    .object({
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        blocked: z.number().int().nonnegative(),
        unsupported: z.number().int().nonnegative(),
        untested: z.number().int().nonnegative()
    })
    .readonly();

export type QualificationCounts = z.infer<typeof qualificationCountsSchema>;

/**
One qualification run: the evidence it produced and the verdict it reached.
*/
export const qualificationRunSchema = z
    .object({
        runId: z.string().min(1).max(128),
        generation: z.string().min(1).max(128),
        startedAt: canonicalTimestampSchema,
        /**
    Null while the run is still in flight. A run that never completed is the
    one a later run resumes.
        */
        completedAt: canonicalTimestampSchema.nullable(),
        status: z.enum(QUALIFICATION_STATUSES),
        areas: z.array(z.enum(QUALIFICATION_AREAS)).readonly(),
        counts: qualificationCountsSchema,
        checks: z.array(qualificationEvidenceSchema).readonly()
    })
    .readonly();

export type QualificationRun = z.infer<typeof qualificationRunSchema>;

/**
The read-only Control API response.

`run` is null when no run has been recorded on this machine; the response
never invents an empty run, because "nothing was checked" and "everything was
checked and nothing was found" are different facts.

`stale` says the recorded run belongs to a generation other than the one
currently installed. Its evidence still says what it observed, but it does
not describe the runtime that is serving now.
*/
export const controlApiQualificationResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_QUALIFICATION_SCHEMA_ID),
        readOnly: z.literal(true),
        generation: z.string().min(1).max(128).nullable(),
        stale: z.boolean(),
        run: qualificationRunSchema.nullable()
    })
    .readonly();

export type ControlApiQualificationResponse = z.infer<typeof controlApiQualificationResponseSchema>;

/**
The verdict a set of checks reaches.

The precedence is deliberate. A broken capability is the worst answer and
always wins, because a report that says `blocked` while something is actually
broken sends the operator after the wrong thing. `blocked` outranks
`untested` because a capability that cannot be observed because something
else is missing is a more specific finding than a check that produced no
evidence. `unsupported` only wins when nothing else did, because a host that
supports none of the checked capabilities has not failed at them.
*/
export function qualificationVerdict(statuses: readonly QualificationStatus[]): QualificationStatus {
    if (statuses.length === 0) return "untested";
    if (statuses.includes("failed")) return "failed";
    if (statuses.includes("blocked")) return "blocked";
    if (statuses.includes("untested")) return "untested";
    if (statuses.includes("unsupported")) return "unsupported";
    return "passed";
}

/**
Count the verdicts a set of checks carries.
*/
export function qualificationCounts(statuses: readonly QualificationStatus[]): QualificationCounts {
    const counts = { passed: 0, failed: 0, blocked: 0, unsupported: 0, untested: 0 };
    for (const status of statuses) counts[status] += 1;
    return counts;
}
