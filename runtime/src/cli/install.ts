import { runInstallCheck, runInstallCommand, type InstallCommandOptions } from "@simulatorlife/autodev-runtime/platform";

/**
The install effects used by the canonical Incur command. Tests inject these
functions instead of changing the host installation.
*/
export interface InstallCommandBackend {
    install(options: InstallCommandOptions): number | Promise<number>;
    check(): number | Promise<number>;
}

export type InstallCommandBackendOverrides = Partial<InstallCommandBackend>;

export function createInstallCommandBackend(overrides: InstallCommandBackendOverrides = {}): InstallCommandBackend {
    return {
        install: overrides.install ?? runInstallCommand,
        check: overrides.check ?? runInstallCheck
    };
}
