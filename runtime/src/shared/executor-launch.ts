/**
The private supervisor launch contract shared by managed execution owners.
*/
export interface ExecutorLaunch {
    readonly program: string;
    readonly programArgs: readonly string[];
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
    readonly command: string;
    readonly provider: string;
    /**
  The AutoDev routing provider the turn was allocated to. The executor
  identity is `provider`; this names the provider an operator reads.
  */
    readonly routingProvider: string;
}
