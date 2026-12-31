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

import { gatewayScopeChecks, type ToolScopeSelection } from "../qualification/checks/gateway-tools.ts";
import { defaultQualificationChecks } from "../qualification/checks/index.ts";
import { runQualification } from "../qualification/runner.ts";

export interface QualifyCommandOptions {
    readonly areas?: readonly QualificationArea[];
    readonly resume?: boolean;
    /**
    Also call each local code tool as these roles in these workspaces.
    */
    readonly toolScopes?: ToolScopeSelection;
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
        const source = { home, repositoryRoot: resolveRuntimeSourceRoot(import.meta.dirname), environment };
        return runQualification({
            ...source,
            codexHome: runtimeHome(environment),
            stateHome: autodevStateHome(environment, home),
            ...(options.toolScopes && { checks: [...defaultQualificationChecks(), ...gatewayScopeChecks(options.toolScopes, source)] }),
            ...(options.areas && { areas: options.areas }),
            ...(options.resume !== undefined && { resume: options.resume })
        });
    }
};
