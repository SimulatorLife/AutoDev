import { runInstallCheck, runInstallCommand } from "@simulatorlife/autodev-runtime/platform";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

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

if (isEntryPoint(import.meta.url)) {
    try {
        process.exitCode = await dispatchInstallCommand(undefined, process.argv.slice(2));
    } catch (error) {
        writeErrorLine(`autodev install: ${errorMessage(error)}`);
        process.exitCode = 2;
    }
}
