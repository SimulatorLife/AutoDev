import {
    ControlApiUnavailableError,
    readControlApiConfig,
    verifyControlApiCompatibility
} from "@simulatorlife/autodev-runtime/control-api/preflight";
import {
    createDefaultServiceRestartDependencies,
    resolveServiceRestartOptions,
    restartModelRouter,
    restartServices,
    type RouterControlApiReadiness
} from "@simulatorlife/autodev-runtime/platform";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

/**
Refresh the Model Router and leave every other managed service alone.
*/
export const ROUTER_ONLY_FLAG = "--router-only";

const CONTROL_API_UNAVAILABLE_REASON_PATTERN = /^The configured AutoDev Control API could not be reached \((.+)\)\./u;

async function verifyControlApi(repositoryRoot: string): Promise<RouterControlApiReadiness> {
    try {
        await verifyControlApiCompatibility(readControlApiConfig(repositoryRoot), undefined, {
            timeoutMs: 1000,
            retryDelayMs: 1
        });
        return { kind: "ready" };
    } catch (error) {
        if (error instanceof ControlApiUnavailableError) {
            const reason = CONTROL_API_UNAVAILABLE_REASON_PATTERN.exec(error.message)?.[1] ?? error.message;
            return { kind: "unavailable", reason };
        }
        return { kind: "incompatible", reason: errorMessage(error) };
    }
}

function reportServiceRestartFailure(error: unknown): void {
    writeErrorLine(`service-restart: ${errorMessage(error)}`);
    process.exitCode = 1;
}

async function runEntryPoint(restart: typeof restartServices): Promise<void> {
    try {
        const options = resolveServiceRestartOptions();
        const dependencies = createDefaultServiceRestartDependencies(options, () => verifyControlApi(options.repositoryRoot));
        process.exitCode = await restart(options, dependencies);
    } catch (error) {
        reportServiceRestartFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint(process.argv.includes(ROUTER_ONLY_FLAG) ? restartModelRouter : restartServices);
}
