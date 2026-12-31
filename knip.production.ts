/**
The production scan's configuration: `knip.jsonc` and what only that scan needs.

- An export its own file uses counts as live. It is shipped code, exported so a
  test can reach it. The whole-repository scan sees the tests and stays strict.
- Package scripts are not read in production mode, and tools started by their
  executable's name are otherwise known only through tests.
*/
import { readFileSync } from "node:fs";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";

interface SharedConfig {
    readonly workspaces: Readonly<Record<string, { readonly entry?: readonly string[]; readonly ignoreDependencies?: readonly string[] }>>;
}

const shared = parseJsoncObject(readFileSync(new URL("knip.jsonc", import.meta.url), "utf8")) as unknown as SharedConfig;
const runtime = shared.workspaces.runtime ?? {};

export default {
    ...shared,
    ignoreExportsUsedInFile: true,
    workspaces: {
        ...shared.workspaces,
        runtime: {
            ...runtime,
            // Started by scripts/openlit/up.sh and scripts/run-autodev-console.sh.
            entry: [...(runtime.entry ?? []), "src/platform/verify-deployed-usage.ts!"],
            ignoreDependencies: [...(runtime.ignoreDependencies ?? []), "lsp-mcp-server", "quota-axi"]
        }
    }
};
