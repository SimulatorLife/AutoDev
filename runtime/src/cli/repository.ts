import path from "node:path";

import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { unsupportedChoice } from "./command-choice.ts";

/**
The repository vocabulary, owned here and consumed by validation and errors.
*/
export const REPO_SUBCOMMANDS = ["bootstrap"] as const;

export interface RepositoryCommandBackend {
    bootstrap(arguments_?: readonly string[]): number;
}

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

const defaultRepositoryBackend: RepositoryCommandBackend = {
    bootstrap: (arguments_ = []) => {
        const script = path.join(repositoryRoot, "scripts", "bootstrap-repo-exclusions.sh");
        return runCommandSync(script, arguments_, { stdio: "inherit" }).status ?? 1;
    }
};

export function dispatchRepositoryCommand(
    subcommand: string,
    arguments_: readonly string[] = [],
    backend: RepositoryCommandBackend = defaultRepositoryBackend
): number {
    // One arm, so a `switch` would only trip `sonarjs/no-small-switch`; the
    // rejection below is still the family's single place an unusable subcommand is
    // reported.
    if (subcommand === "bootstrap") return backend.bootstrap(arguments_);
    throw unsupportedChoice("repo subcommand", subcommand, REPO_SUBCOMMANDS);
}
