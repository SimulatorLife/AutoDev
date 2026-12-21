import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
Resolve AutoDev's own runtime home directory (`$AUTODEV_HOME`, else `~/.autodev`).
*/
export function autodevHome(environment: NodeJS.ProcessEnv = process.env, home = environment.HOME?.trim() || homedir()): string {
    return environment.AUTODEV_HOME?.trim() || path.join(home, ".autodev");
}

/**
Resolve AutoDev's persistent state home (`$AUTODEV_HOME`, legacy `$CODEX_HOME`, else `~/.autodev`).
*/
export function resolveAutodevStateHome(environment: NodeJS.ProcessEnv = process.env, home: string = environment.HOME?.trim() || homedir()): string {
    return environment.AUTODEV_HOME?.trim() || environment.CODEX_HOME?.trim() || path.join(home, ".autodev");
}

/**
Consumer configuration belongs to the AutoDev installation, independent of the provider running the process.
*/
export function resolveAutodevConfigDirectory(
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    const explicit = environment.AUTODEV_CONFIG_DIR?.trim();
    if (explicit) return path.resolve(explicit);
    return path.join(autodevHome(environment, home), "config");
}

export function consumerConfigFilePath(environment: NodeJS.ProcessEnv = process.env, home: string = environment.HOME?.trim() || homedir()): string {
    const explicit = environment.AUTODEV_CONSUMER_CONFIG_FILE?.trim();
    if (explicit) return path.resolve(explicit);
    return path.join(resolveAutodevConfigDirectory(environment, home), "consumer.json");
}

export function writableWorkspaceCatalogFilePath(
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    const explicit = environment.AUTODEV_WORKSPACES_FILE?.trim();
    if (explicit) return path.resolve(explicit);
    return path.join(resolveAutodevConfigDirectory(environment, home), "workspaces.json");
}

export function resolveWorkspaceCatalogFilePath(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    const explicit = environment.AUTODEV_WORKSPACES_FILE?.trim();
    if (explicit) return path.resolve(explicit);
    // The consumer's config directory owns the catalogue when the consumer
    // has one, whether or not the catalogue file has been created yet. The
    // repository's own catalogue belongs to the checkout the CLI runs from, so
    // a consumer's read and write never fall back to it.
    const consumerDirectory = resolveAutodevConfigDirectory(environment, home);
    if (existsSync(consumerDirectory)) return path.join(consumerDirectory, "workspaces.json");
    return path.join(repositoryRoot, "config", "workspaces.json");
}

export function writableSchedulerPolicyFilePath(
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    const explicit = environment.AUTODEV_WEIGHTS_FILE?.trim();
    if (explicit) return path.resolve(explicit);
    return path.join(resolveAutodevConfigDirectory(environment, home), "weights.json");
}

/**
A configuration file the consumer owns: the environment override that points at it,
the name it carries inside the consumer's config directory, and the repository copy
that serves as the fallback when the consumer has not created its own.
*/
interface ConsumerOwnedConfigFile {
    overrideVariable: "AUTODEV_WEIGHTS_FILE" | "AUTODEV_VALIDATION_PROFILES_FILE";
    consumerFileName: string;
    repositoryFallback: readonly string[];
}

/**
Resolve a configuration file the consumer owns: an explicit environment override
wins, then the consumer's own file when it exists, then the repository's copy.
*/
function resolveConsumerOwnedConfigFile(repositoryRoot: string, environment: NodeJS.ProcessEnv, home: string, file: ConsumerOwnedConfigFile): string {
    const explicit = environment[file.overrideVariable]?.trim();
    if (explicit) return path.resolve(explicit);
    const consumerPath = path.join(resolveAutodevConfigDirectory(environment, home), file.consumerFileName);
    if (existsSync(consumerPath)) return consumerPath;
    return path.join(repositoryRoot, ...file.repositoryFallback);
}

export function resolveSchedulerPolicyFilePath(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    return resolveConsumerOwnedConfigFile(repositoryRoot, environment, home, {
        overrideVariable: "AUTODEV_WEIGHTS_FILE",
        consumerFileName: "weights.json",
        repositoryFallback: [".github", "workflows", "weights.json"]
    });
}

export function writableValidationProfilesFilePath(
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    const explicit = environment.AUTODEV_VALIDATION_PROFILES_FILE?.trim();
    if (explicit) return path.resolve(explicit);
    return path.join(resolveAutodevConfigDirectory(environment, home), "validation-profiles.json");
}

export function resolveValidationProfilesFilePath(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || homedir()
): string {
    return resolveConsumerOwnedConfigFile(repositoryRoot, environment, home, {
        overrideVariable: "AUTODEV_VALIDATION_PROFILES_FILE",
        consumerFileName: "validation-profiles.json",
        repositoryFallback: [".github", "ci", "validation-profiles.json"]
    });
}
