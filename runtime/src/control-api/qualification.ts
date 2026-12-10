/**
The qualification read.

It publishes the last recorded qualification run. It never runs a check: the
read is a projection of what was recorded, so a page that loads it does not
probe the installation, and the answer it shows is the answer the run gave.

The generation the run was bound to is published beside the generation that
is installed now. A run recorded against a replaced generation is still
evidence -- it says what it observed -- but it is marked stale rather than
presented as a statement about the running system.
*/
import { CONTROL_API_QUALIFICATION_SCHEMA_ID, type ControlApiQualificationResponse } from "@simulatorlife/autodev-core";

import { qualificationGeneration } from "../qualification/generation.ts";
import { readQualificationRun } from "../qualification/store.ts";
import { autodevStateHome } from "../shared/autodev-home.ts";

/**
The recorded run could not be read.

A journal that exists but cannot be read is not the same fact as no journal,
so the read fails loudly instead of reporting an empty run.
*/
export class QualificationRunUnavailableError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = "QualificationRunUnavailableError";
    }
}

/**
The last recorded qualification run.
*/
export function qualificationView(
    codexHome: string,
    environment: NodeJS.ProcessEnv = process.env
): ControlApiQualificationResponse {
    const read = readQualificationRun(autodevStateHome(environment));
    if (read.status === "unreadable") {
        throw new QualificationRunUnavailableError(read.reason);
    }
    const generation = qualificationGeneration(codexHome);
    return {
        schema: CONTROL_API_QUALIFICATION_SCHEMA_ID,
        readOnly: true,
        generation,
        stale: read.status === "recorded" && read.run.generation !== generation,
        run: read.status === "recorded" ? read.run : null
    };
}
