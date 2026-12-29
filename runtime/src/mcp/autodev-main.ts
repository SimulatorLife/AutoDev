import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { readScopedTaskEvidence } from "../shared/scoped-task-evidence.ts";

async function runAutoDevelopmentMain(): Promise<void> {
    // The operation tree is loaded after the compile cache is enabled: it is
    // several hundred modules, and compiling them again in every server is
    // the larger part of a start.
    enableRuntimeCompileCache();
    const { createAutoDevelopmentCli } = await import("../operations/autodev.ts");
    try {
        const scopedTaskEvidence = readScopedTaskEvidence(process.env);
        await createAutoDevelopmentCli({ ...(scopedTaskEvidence && { scopedTaskEvidence }) }).serve(["--mcp"]);
    } catch (error) {
        process.stderr.write("autodev mcp: " + errorMessage(error) + "\n");
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    void runAutoDevelopmentMain();
}
