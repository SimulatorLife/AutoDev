/**
The text rendering of a qualification run.

The renderer lives beside the run rather than in the CLI so that every
consumer of a run reads the same verdicts the same way. A status is a fact
about the installation, and the words that state it are part of that fact.
*/
import type { QualificationEvidence, QualificationRun } from "@simulatorlife/autodev-core";

/**
Render a run as the lines an operator reads.

Every check is listed, including the ones that passed and the ones this host
cannot support. A report that lists only the failures cannot be read as a
summary of the installation.
*/
export function formatQualificationRun(run: QualificationRun): string[] {
    const lines = [
        `AutoDev qualification: ${run.status} (generation ${run.generation}, ${String(run.checks.length)} checks)`
    ];
    for (const evidence of run.checks) {
        lines.push(`  [${evidence.status}] ${evidence.area}/${evidence.id} — ${evidence.title}`);
        if (evidence.detail) lines.push(`      ${evidence.detail}`);
        if (evidence.remediation) lines.push(`      next: ${evidence.remediation}`);
    }
    lines.push(
        `Summary: ${String(run.counts.passed)} passed, ${String(run.counts.failed)} failed, ${String(run.counts.blocked)} blocked, ${String(run.counts.unsupported)} unsupported, ${String(run.counts.untested)} untested`
    );
    return lines;
}

/**
The evidence of one check, or null when the run does not carry it.
*/
export function qualificationEvidence(run: QualificationRun, id: string): QualificationEvidence | null {
    return run.checks.find((evidence) => evidence.id === id) ?? null;
}
