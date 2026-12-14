import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { createAutoDevelopmentRootCli } from "./root.ts";

/**
Run the composed Incur CLI with an explicit argv list or the process arguments.
*/
export async function runMain(argv: string[] = process.argv.slice(2)): Promise<number> {
    // pnpm may forward its argument separator; it is not a root command.
    const commandArguments = argv[0] === "--" ? argv.slice(1) : argv;
    await createAutoDevelopmentRootCli().serve(commandArguments);
    return Number(process.exitCode ?? 0);
}

async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
    try {
        process.exitCode = await runMain(argv);
    } catch (error) {
        writeErrorLine(`autodev: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    await runCli();
}
