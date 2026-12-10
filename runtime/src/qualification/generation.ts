/**
The runtime generation a qualification run is bound to.

The generation is the installed Runtime source tree the run observed. It is
read here rather than in the runner so that a reader of the recorded run --
the Control API -- can bind the run it publishes to the generation that is
installed now without loading the checks.
*/
import { currentRuntimeSourceGeneration } from "../platform/runtime-source-generation.ts";

/**
The generation a run is bound to when nothing is installed.

It is a distinct value rather than an empty one so that a report about an
absent installation cannot be read as a report about an installed one whose
generation was simply not recorded.
*/
export const QUALIFICATION_UNINSTALLED_GENERATION = "uninstalled";

/**
The generation the installation currently publishes.
*/
export function qualificationGeneration(codexHome: string): string {
    return currentRuntimeSourceGeneration(codexHome) ?? QUALIFICATION_UNINSTALLED_GENERATION;
}
