import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";

async function runAutoDevelopmentMain(): Promise<void> {
    // The operation tree is loaded after the compile cache is enabled: it is
    // several hundred modules, and compiling them again in every server is
    // the larger part of a start.
    enableRuntimeCompileCache();
    const { createAutoDevelopmentCli } = await import("../operations/autodev.ts");
    try {
        await createAutoDevelopmentCli().serve(["--mcp"]);
    } catch (error) {
        process.stderr.write("autodev mcp: " + errorMessage(error) + "\n");
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    void runAutoDevelopmentMain();
}
