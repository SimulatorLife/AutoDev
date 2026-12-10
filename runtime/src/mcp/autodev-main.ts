import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";

async function runAutoDevelopmentMain(): Promise<void> {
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
