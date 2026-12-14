/**
The qualification runner.

It executes the checks, records each verdict as it is produced, and binds
every verdict to the runtime generation the run observed. A run that is
interrupted keeps the evidence it had already produced, and the next run
resumes it.

Resuming is generation-bound on purpose. Evidence observed under one
installed generation describes that generation; a runtime that has since been
replaced is a different system, and its evidence is not a statement about
what is installed now. So a journal recorded for another generation is
discarded rather than reused.
*/
import { randomUUID } from "node:crypto";

import {
    QUALIFICATION_AREAS,
    type QualificationArea,
    qualificationCounts,
    type QualificationEvidence,
    type QualificationRun,
    qualificationVerdict
} from "@simulatorlife/autodev-core";

import { defaultQualificationChecks } from "./checks/index.ts";
import { qualificationGeneration } from "./generation.ts";
import { readQualificationRun, writeQualificationRun } from "./store.ts";
import type { QualificationCheck, QualificationContext, QualificationOutcome } from "./types.ts";

/**
How long one check may take before the run stops waiting for it.

A check that does not answer has not observed the capability, so the verdict
is `blocked` rather than a failure: the thing under test may well be fine.
*/
export const QUALIFICATION_CHECK_TIMEOUT_MS = 30_000;

export interface QualificationRunOptions {
    readonly codexHome: string;
    readonly home: string;
    readonly stateHome: string;
    readonly repositoryRoot: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    /**
  The areas to cover. Every area is covered when this is absent.
    */
    readonly areas?: readonly QualificationArea[];
    /**
  The checks to run. The default registry is used when this is absent.
    */
    readonly checks?: readonly QualificationCheck[];
    /**
  Resume an interrupted run recorded for the same generation. A run that
  already completed is never resumed: its evidence is a record of a finished
  run, and re-running the checks is how fresh evidence is produced.
    */
    readonly resume?: boolean;
    readonly now?: () => Date;
    readonly timeoutMs?: number;
    /**
  Called with every verdict as it is produced, so a caller can stream the
  run's progress.
    */
    readonly onEvidence?: (evidence: QualificationEvidence) => void;
}

/**
Run the qualification checks and record the run.

The returned run is the same record the journal holds, so the caller and the
Control API read one run rather than two answers.
*/
export async function runQualification(options: QualificationRunOptions): Promise<QualificationRun> {
    const now = options.now ?? (() => new Date());
    const generation = qualificationGeneration(options.codexHome);
    const context: QualificationContext = {
        codexHome: options.codexHome,
        home: options.home,
        stateHome: options.stateHome,
        repositoryRoot: options.repositoryRoot,
        environment: options.environment,
        platform: options.platform ?? process.platform,
        generation,
        now
    };
    const selected = selectChecks(options.checks ?? defaultQualificationChecks(), options.areas);
    const reusable = reusableEvidence(options, generation, selected);
    const runId = randomUUID();
    const startedAt = now().toISOString();
    const checks: QualificationEvidence[] = [];

    const runCheck = async (check: QualificationCheck): Promise<void> => {
        assertGenerationUnchanged(options.codexHome, generation);
        const reused = reusable.get(check.id);
        if (reused) {
            checks.push(reused);
            options.onEvidence?.(reused);
            return;
        }
        const evidence = await observeCheck(check, context, options.timeoutMs ?? QUALIFICATION_CHECK_TIMEOUT_MS, now);
        assertGenerationUnchanged(options.codexHome, generation);
        checks.push(evidence);
        options.onEvidence?.(evidence);
        // The journal is written after every verdict, so an interrupted run
        // keeps the evidence it had already produced.
        writeQualificationRun(options.stateHome, {
            runId,
            generation,
            startedAt,
            completedAt: null,
            status: "untested",
            areas: areasOf(selected),
            counts: qualificationCounts(checks.map((entry) => entry.status)),
            checks
        });
    };
    await runChecksInOrder(selected, runCheck);

    assertGenerationUnchanged(options.codexHome, generation);
    const statuses = checks.map((entry) => entry.status);
    const run: QualificationRun = {
        runId,
        generation,
        startedAt,
        completedAt: now().toISOString(),
        status: qualificationVerdict(statuses),
        areas: areasOf(selected),
        counts: qualificationCounts(statuses),
        checks
    };
    writeQualificationRun(options.stateHome, run);
    return run;
}

/**
Run the checks one after another.

The checks observe the installed runtime in order, and each one asserts that
the generation did not change under it, so they must not overlap.
*/
async function runChecksInOrder(checks: readonly QualificationCheck[], run: (check: QualificationCheck) => Promise<void>): Promise<void> {
    const [check, ...rest] = checks;
    if (check === undefined) return;
    await run(check);
    await runChecksInOrder(rest, run);
}

function assertGenerationUnchanged(codexHome: string, expected: string): void {
    if (qualificationGeneration(codexHome) !== expected) {
        throw new Error("Installed runtime generation changed during qualification. Run qualification again against the new generation.");
    }
}

/**
The checks a run covers, in registry order.
*/
function selectChecks(checks: readonly QualificationCheck[], areas: readonly QualificationArea[] | undefined): readonly QualificationCheck[] {
    if (!areas || areas.length === 0) return checks;
    const wanted = new Set(areas);
    return checks.filter((check) => wanted.has(check.area));
}

/**
The areas a set of checks covers, in the contract's own order.
*/
function areasOf(checks: readonly QualificationCheck[]): readonly QualificationArea[] {
    const covered = new Set(checks.map((check) => check.area));
    return QUALIFICATION_AREAS.filter((area) => covered.has(area));
}

/**
The evidence a resumed run may reuse.

Only an interrupted run of the same generation is resumable, and only the
checks this run covers.
*/
function reusableEvidence(
    options: QualificationRunOptions,
    generation: string,
    selected: readonly QualificationCheck[]
): Map<string, QualificationEvidence> {
    const reusable = new Map<string, QualificationEvidence>();
    if (options.resume === false) return reusable;
    const recorded = readQualificationRun(options.stateHome);
    if (recorded.status !== "recorded") return reusable;
    if (recorded.run.completedAt !== null) return reusable;
    if (recorded.run.generation !== generation) return reusable;
    const covered = new Set(selected.map((check) => check.id));
    for (const evidence of recorded.run.checks) {
        if (covered.has(evidence.id) && evidence.generation === generation) reusable.set(evidence.id, evidence);
    }
    return reusable;
}

/**
Run one check and turn whatever it concludes into a verdict.

A check that throws failed; a check that does not answer in time is blocked.
Neither is silently dropped, because a report that omits a check reads as a
report about a system without that capability.
*/
async function observeCheck(
    check: QualificationCheck,
    context: QualificationContext,
    timeoutMs: number,
    now: () => Date
): Promise<QualificationEvidence> {
    const observedAt = now().toISOString();
    let outcome: QualificationOutcome;
    try {
        outcome = await withTimeout(check.run(context), timeoutMs);
    } catch (error) {
        if (error instanceof QualificationTimeout) {
            outcome = {
                status: "blocked",
                detail: `The check did not answer within ${String(timeoutMs)}ms.`,
                remediation: "Run the check again, or inspect the service it observes."
            };
        } else {
            outcome = {
                status: "failed",
                detail: bounded(error instanceof Error ? error.message : String(error))
            };
        }
    }
    return {
        id: check.id,
        area: check.area,
        title: check.title,
        status: outcome.status,
        generation: context.generation,
        observedAt,
        ...(outcome.detail !== undefined && { detail: outcome.detail }),
        ...(outcome.remediation !== undefined && { remediation: outcome.remediation })
    };
}

/**
A check that did not answer in time.
*/
class QualificationTimeout extends Error {
    constructor() {
        super("The qualification check timed out.");
        this.name = "QualificationTimeout";
    }
}

/**
Wait for a check, without waiting forever.

A check that already answered synchronously is adopted as the answer it is, so
the timeout only governs the checks that are still working.
*/
async function withTimeout<T>(work: T | Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            Promise.resolve(work),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new QualificationTimeout()), timeoutMs);
                // Keep the process alive until the blocked verdict can be persisted.
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
Bound a diagnostic to what the contract accepts.
*/
function bounded(message: string): string {
    return message.length > 2000 ? `${message.slice(0, 2000)}` : message;
}
