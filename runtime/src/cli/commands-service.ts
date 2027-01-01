/**
The Runtime Commands service host's process entry point.

The host is a supervised service: launchd starts it, the installer
reconciles it, and a readiness check proves it serves. Those three
callers reach this module by path, so it is a composition root rather
than a library: it is the one place that binds the platform layer's
host manager to the Runtime's Commands service.

launchd runs this module from a physical source generation, so the
process it starts belongs to one installed Runtime and not to the
editable checkout.
*/
import {
    defaultCommandsServiceHostDependencies,
    ensureCommandsServiceHost,
    isCommandsServiceHostReady,
    runCommandsServiceHost,
    stopCommandsServiceHost
} from "@simulatorlife/autodev-runtime/platform";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

const USAGE = "usage: commands-service <run|check|reconcile|stop> <repository-root> <home> <codex-home>";

function commandArguments(): string[] {
    return process.argv.slice(2);
}

function commandEnvironment(): NodeJS.ProcessEnv {
    return process.env;
}

function reportFailure(message: string): void {
    writeErrorLine(message);
    process.exitCode = 1;
}

/**
Run one host operation and report its outcome. Only locally constructed
errors are printed; a failure inside the service may carry private
detail, so it is reported without it.
*/
async function runMode(mode: string, repositoryRoot: string, home: string, codexHome: string): Promise<number> {
    const paths = { repositoryRoot, home, codexHome };
    const dependencies = defaultCommandsServiceHostDependencies();
    if (mode === "run") return runCommandsServiceHost(paths, commandEnvironment(), dependencies);
    if (mode === "check") return (await isCommandsServiceHostReady(paths, dependencies)) ? 0 : 1;
    if (mode === "reconcile") {
        await ensureCommandsServiceHost(paths, dependencies);
        return 0;
    }
    if (mode === "stop") {
        await stopCommandsServiceHost(paths, dependencies);
        return 0;
    }
    throw new Error(USAGE);
}

async function runEntryPoint(): Promise<void> {
    const [mode, repositoryRoot, home, codexHome] = commandArguments();
    if (!mode || !repositoryRoot || !home || !codexHome) {
        reportFailure(USAGE);
        return;
    }
    try {
        const status = await runMode(mode, repositoryRoot, home, codexHome);
        process.exitCode = status;
    } catch (error) {
        reportFailure("commands-service: " + errorMessage(error));
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
