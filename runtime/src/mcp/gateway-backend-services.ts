import { CodeGraphService } from "./code-graph-service.ts";
import { CommandScheduler } from "./command-scheduler.ts";

/**
One process-wide set of services shared by the gateway backend pool.
*/
export function createGatewayBackendServices(environment: NodeJS.ProcessEnv): {
    readonly commandsScheduler: CommandScheduler;
    readonly codeGraph: CodeGraphService;
} {
    return {
        commandsScheduler: new CommandScheduler(),
        codeGraph: new CodeGraphService({ environment })
    };
}
