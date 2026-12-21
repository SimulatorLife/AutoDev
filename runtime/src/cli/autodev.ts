import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";

/**
Run the composed Incur CLI with an explicit argv list or the process arguments.
*/
export async function runMain(argv: string[] = process.argv.slice(2)): Promise<number> {
    // The command tree is loaded after the compile cache is enabled: it is
    // several hundred modules, and compiling them again in every process is
    // the larger part of a start.
    enableRuntimeCompileCache();
    // pnpm may forward its argument separator; it is not a root command.
    const commandArguments = argv[0] === "--" ? argv.slice(1) : argv;
    const { createAutoDevelopmentRootCli } = await import("./root.ts");
    const cli = await createAutoDevelopmentRootCli(process.env, process.cwd(), commandArguments[0]);
    await cli.serve(commandArguments);
    return Number(process.exitCode ?? 0);
}

function setProcessExitCode(code: number): void {
    process.exitCode = code;
}

async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
    try {
        setProcessExitCode(await runMain(argv));
    } catch (error) {
        writeErrorLine(`autodev: ${error instanceof Error ? error.message : error}`);
        setProcessExitCode(2);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runCli();
}
