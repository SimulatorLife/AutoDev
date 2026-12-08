import { runInstallCheck, runInstallCommand } from "@simulatorlife/autodev-runtime/platform";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

export interface InstallCommandBackend {
    install(arguments_?: readonly string[]): number | Promise<number>;
}

const defaultInstaller: InstallCommandBackend = {
    install: (arguments_ = []) => (arguments_.length === 1 && arguments_[0] === "--check" ? runInstallCheck() : runInstallCommand(arguments_))
};

export function dispatchInstallCommand(
    backend: InstallCommandBackend = defaultInstaller,
    arguments_: readonly string[] = []
): number | Promise<number> {
    return backend.install(arguments_);
}

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

async function runEntryPoint(): Promise<void> {
    try {
        setExitCode(await dispatchInstallCommand(undefined, process.argv.slice(2)));
    } catch (error) {
        writeErrorLine(`autodev install: ${errorMessage(error)}`);
        setExitCode(2);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
