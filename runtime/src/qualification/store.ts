/**
The qualification run journal.

A run is recorded as it goes, not only when it finishes, so an interrupted
run keeps the evidence it had already produced. The next run resumes that
journal instead of starting over, and the Control API can publish the last
recorded run whether or not it completed.

The journal is a private file: it names the installed runtime generation and
the capabilities that were observed, and it lives beside the other Runtime
state under the AutoDev state home.
*/
import path from "node:path";

import { type QualificationRun, qualificationRunSchema } from "@simulatorlife/autodev-core";

import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";

/**
The journal's file name inside the qualification directory.
*/
export const QUALIFICATION_RUN_FILE = "last-run.json";

/**
Where the qualification journal lives under the AutoDev state home.
*/
export function qualificationDirectory(stateHome: string): string {
    return path.join(stateHome, "qualification");
}

/**
The journal's own path.
*/
export function qualificationRunFile(stateHome: string): string {
    return path.join(qualificationDirectory(stateHome), QUALIFICATION_RUN_FILE);
}

/**
The recorded run, or why there is none.

`unreadable` is separate from `absent` because a corrupt journal is not the
same fact as no journal: the first means evidence exists and cannot be read,
and the second means there is nothing to read. A consumer that renders both
as "no run recorded" turns a broken file into a clean report.
*/
export type QualificationRunRead =
    | { readonly status: "recorded"; readonly run: QualificationRun }
    | { readonly status: "absent" }
    | { readonly status: "unreadable"; readonly reason: string };

/**
Read the recorded run.
*/
export function readQualificationRun(stateHome: string): QualificationRunRead {
    const file = qualificationRunFile(stateHome);
    let raw: string;
    try {
        raw = privateRead(file);
    } catch (error) {
        return { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
    }
    if (raw === "") return { status: "absent" };
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return {
            status: "unreadable",
            reason: `The qualification journal is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
        };
    }
    const result = qualificationRunSchema.safeParse(parsed);
    if (!result.success) {
        return { status: "unreadable", reason: "The qualification journal does not match the qualification contract." };
    }
    return { status: "recorded", run: result.data };
}

/**
Record the run, replacing whatever was recorded before.

The write is atomic and private, so a reader never sees a half-written
journal and the file never carries evidence the operator can read.
*/
export function writeQualificationRun(stateHome: string, run: QualificationRun): void {
    const directory = qualificationDirectory(stateHome);
    ensurePrivateDirectory(directory);
    privateWrite(qualificationRunFile(stateHome), `${JSON.stringify(run, null, 2)}\n`);
}
