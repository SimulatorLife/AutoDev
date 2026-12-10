/**
The Runtime's qualification surface.

`pnpm autodev -- qualify` runs the checks; the Control API publishes the
last recorded run. Both read the same typed contract from Core and the same
journal from this layer.
*/
export { defaultQualificationChecks, QUALIFICATION_CHECKS } from "./checks/index.ts";
export { formatQualificationRun, qualificationEvidence } from "./format.ts";
export { QUALIFICATION_UNINSTALLED_GENERATION, qualificationGeneration } from "./generation.ts";
export { QUALIFICATION_CHECK_TIMEOUT_MS, type QualificationRunOptions, runQualification } from "./runner.ts";
export {
    QUALIFICATION_RUN_FILE,
    qualificationDirectory,
    qualificationRunFile,
    type QualificationRunRead,
    readQualificationRun,
    writeQualificationRun
} from "./store.ts";
export {
    blocked,
    failed,
    passed,
    type QualificationCheck,
    type QualificationContext,
    type QualificationOutcome,
    unsupported,
    untested
} from "./types.ts";
