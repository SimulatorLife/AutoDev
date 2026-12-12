/**
Activate a materialized installation as its own detached process.

The Commands broker starts this after a `run_script` host install settles
successfully. Activation restarts the gateway that hosts the broker, so it
runs outside the broker and first waits briefly, letting the broker record
the install's result before the gateway goes away.

Usage: install-activation.ts <repositoryRoot> <home> <codexHome> <delayMs>
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { activateMaterializedInstallation } from "./install-command.ts";
import { sleep } from "./sleep.ts";

const MAX_DELAY_MS = 60_000;

export function parseInstallActivationArguments(arguments_: readonly string[]): {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
    readonly delayMs: number;
} {
    const [repositoryRoot, home, codexHome, delay] = arguments_;
    const delayMs = Number(delay);
    if (
        !repositoryRoot ||
        !home ||
        !codexHome ||
        arguments_.length !== 4 ||
        !Number.isSafeInteger(delayMs) ||
        delayMs < 0 ||
        delayMs > MAX_DELAY_MS
    ) {
        throw new Error("usage: install-activation.ts <repositoryRoot> <home> <codexHome> <delayMs>");
    }
    return { repositoryRoot, home, codexHome, delayMs };
}

/**
Wait out the delay, then activate: 0 once the services are reconciled and
restarted, 1 with the reason on stderr otherwise.
*/
async function activateAfterDelay(argv: readonly string[]): Promise<number> {
    try {
        const { delayMs, ...paths } = parseInstallActivationArguments(argv);
        await sleep(delayMs);
        await activateMaterializedInstallation(paths);
        writeErrorLine("autodev install activation: services reconciled and restarted.");
        return 0;
    } catch (error) {
        writeErrorLine(`autodev install activation: ${errorMessage(error)}`);
        return 1;
    }
}

async function runEntryPoint(argv: readonly string[]): Promise<void> {
    process.exitCode = await activateAfterDelay(argv);
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint(process.argv.slice(2));
}
