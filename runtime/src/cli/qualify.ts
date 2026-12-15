/**
The installed system's qualification checks.

The command observes; it never installs, restarts or reconfigures. It runs
the checks the Runtime owns and records the run so an interrupted run can be
resumed.
*/
import { homedir } from "node:os";
import path from "node:path";

import { type QualificationArea, type QualificationRun } from "@simulatorlife/autodev-core";
import { autodevStateHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { runQualification } from "../qualification/runner.ts";

export interface QualifyCommandOptions {
    readonly areas?: readonly QualificationArea[];
    readonly resume?: boolean;
}

export interface QualifyCommandBackend {
    qualify(options: QualifyCommandOptions): Promise<QualificationRun>;
}

/**
The codex home the installation lives in.
*/
function runtimeHome(environment: NodeJS.ProcessEnv): string {
    return environment.CODEX_HOME?.trim() || path.join(environment.HOME?.trim() || homedir(), ".codex");
}

export const defaultQualifyBackend: QualifyCommandBackend = {
    qualify: (options) => {
        const environment = process.env;
        const home = environment.HOME?.trim() || homedir();
        return runQualification({
            codexHome: runtimeHome(environment),
            home,
            stateHome: autodevStateHome(environment, home),
            repositoryRoot: resolveRuntimeSourceRoot(import.meta.dirname),
            environment,
            ...(options.areas && { areas: options.areas }),
            ...(options.resume !== undefined && { resume: options.resume })
        });
    }
};
