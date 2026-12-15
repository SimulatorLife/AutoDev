import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
Update only the private root manifest using semantic-release's calculated version.
No package manager or package publication is involved.
*/
export async function prepare(_pluginConfig, { cwd, nextRelease }) {
    const manifestPath = path.join(cwd, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.private !== true) {
        throw new Error("The AutoDev release manifest must be private.");
    }
    if (manifest.version !== nextRelease.version) {
        manifest.version = nextRelease.version;
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    }
}
