/**
`pnpm autodev -- qualify`: run the installed system's qualification checks and
report what they observed.

The command observes; it never installs, restarts or reconfigures. It runs
the checks the Runtime owns, records the run so an interrupted run can be
resumed, and prints the typed run it recorded.

The exit code says whether the installation qualified. `passed` and
`unsupported` are successes: a host that does not support a capability has
not failed at it. `failed`, `blocked` and `untested` are not, because none of
them is a statement that the capability works.
*/
import { homedir } from "node:os";
import path from "node:path";

import { QUALIFICATION_AREAS, type QualificationArea, type QualificationRun } from "@simulatorlife/autodev-core";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { autodevStateHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { formatQualificationRun, runQualification } from "../qualification/index.ts";
import { unsupportedChoice } from "./command-choice.ts";

export interface QualifyCommandOptions {
    readonly areas?: readonly QualificationArea[];
    readonly resume?: boolean;
    readonly json?: boolean;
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

const defaultQualifyBackend: QualifyCommandBackend = {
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

/**
Parse the command's own arguments.
*/
export function parseQualifyArguments(arguments_: readonly string[]): QualifyCommandOptions {
    const areas: QualificationArea[] = [];
    let isJson = false;
    let shouldResume = true;
    for (let index = 0; index < arguments_.length; index += 1) {
        const argument = arguments_[index];
        if (argument === "--json") {
            isJson = true;
            continue;
        }
        if (argument === "--no-resume") {
            shouldResume = false;
            continue;
        }
        if (argument === "--area") {
            const value = arguments_[index + 1];
            index += 1;
            if (!value) throw new ConfigError("qualify --area requires an area name");
            if (!(QUALIFICATION_AREAS as readonly string[]).includes(value)) {
                throw unsupportedChoice("qualification area", value, QUALIFICATION_AREAS);
            }
            areas.push(value as QualificationArea);
            continue;
        }
        throw new ConfigError(`unsupported qualify argument: ${argument}`);
    }
    return {
        ...(areas.length > 0 && { areas }),
        resume: shouldResume,
        json: isJson
    };
}

/**
Run the qualification and report it.
*/
export async function dispatchQualifyCommand(
    arguments_: readonly string[],
    backend: QualifyCommandBackend = defaultQualifyBackend
): Promise<number> {
    const options = parseQualifyArguments(arguments_);
    const run = await backend.qualify(options);
    if (options.json) {
        writeLine(JSON.stringify(run, null, 2));
    } else {
        for (const line of formatQualificationRun(run)) writeLine(line);
    }
    return run.status === "passed" || run.status === "unsupported" ? 0 : 1;
}
