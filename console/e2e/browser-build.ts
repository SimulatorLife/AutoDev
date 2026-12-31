import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CONSOLE_BUILD_DIST_DIR } from "../src/lib/build-output.ts";

/**
Remove the production build one browser run made for itself.

`next build` also points the generated `next-env.d.ts` at the directory it
built into, and the typecheck reads that file, so the reference goes back to
the ordinary build with the directory. Without an ordinary build there is
nothing to refer to, and Next writes the file again when it next needs it.
*/
export function removeBrowserBuild(consoleRoot: string, distributionDirectory: string): void {
    const environmentTypes = path.join(consoleRoot, "next-env.d.ts");
    const reference = `./${distributionDirectory}/`;
    const content = existsSync(environmentTypes) ? readFileSync(environmentTypes, "utf8") : "";
    if (content.includes(reference)) {
        if (existsSync(path.join(consoleRoot, CONSOLE_BUILD_DIST_DIR, "types"))) {
            writeFileSync(
                environmentTypes,
                content.replaceAll(reference, () => `./${CONSOLE_BUILD_DIST_DIR}/`)
            );
        } else {
            rmSync(environmentTypes);
        }
    }
    rmSync(path.join(consoleRoot, distributionDirectory), { recursive: true, force: true });
}
