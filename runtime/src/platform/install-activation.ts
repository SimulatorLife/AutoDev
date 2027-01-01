/**
The two steps of a `run_script` host install that its confined command cannot
take, each run by the Commands broker as its own process.

`check` runs before the command. It refuses, with the reason on stderr, when
the running Router could not be handed over to the checkout.

`activate` runs detached after the command settles successfully. Activation
restarts the gateway that hosts the broker, so it runs outside the broker and
first waits briefly, letting the broker record the install's result before the
gateway goes away.

Usage: install-activation.ts check <repositoryRoot> <home> <codexHome>
       install-activation.ts activate <repositoryRoot> <home> <codexHome> <delayMs>
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { activateMaterializedInstallation, type InstallationPaths } from "./install-command.ts";
import { assertRouterCanBeHandedOver } from "./router-handover-preflight.ts";
import { sleep } from "./sleep.ts";

const MAX_DELAY_MS = 60_000;

const USAGE =
    "usage: install-activation.ts check <repositoryRoot> <home> <codexHome> | install-activation.ts activate <repositoryRoot> <home> <codexHome> <delayMs>";

type InstallActivationRequest = InstallationPaths & ({ readonly action: "check" } | { readonly action: "activate"; readonly delayMs: number });

export function parseInstallActivationArguments(arguments_: readonly string[]): InstallActivationRequest {
    const [action, repositoryRoot, home, codexHome, delay] = arguments_;
    if (action === "check" && repositoryRoot && home && codexHome && arguments_.length === 4) return { action, repositoryRoot, home, codexHome };
    const delayMs = Number(delay);
    if (
        action !== "activate" ||
        !repositoryRoot ||
        !home ||
        !codexHome ||
        arguments_.length !== 5 ||
        !Number.isSafeInteger(delayMs) ||
        delayMs < 0 ||
        delayMs > MAX_DELAY_MS
    ) {
        throw new Error(USAGE);
    }
    return { action, repositoryRoot, home, codexHome, delayMs };
}

/**
Take the requested step: 0 when it succeeds, 1 with the reason on stderr
otherwise.
*/
async function runInstallActivation(argv: readonly string[]): Promise<number> {
    try {
        const request = parseInstallActivationArguments(argv);
        if (request.action === "check") {
            await assertRouterCanBeHandedOver(request.repositoryRoot, request.codexHome);
            return 0;
        }
        const { repositoryRoot, home, codexHome } = request;
        await sleep(request.delayMs);
        await activateMaterializedInstallation({ repositoryRoot, home, codexHome });
        writeErrorLine("autodev install activation: services reconciled and restarted.");
        return 0;
    } catch (error) {
        writeErrorLine(`autodev install activation: ${errorMessage(error)}`);
        return 1;
    }
}

async function runEntryPoint(argv: readonly string[]): Promise<void> {
    process.exitCode = await runInstallActivation(argv);
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint(process.argv.slice(2));
}
