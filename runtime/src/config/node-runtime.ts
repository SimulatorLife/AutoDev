import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import Range from "semver/classes/range.js";

import { ConfigError, readJsonFile } from "./config-files.ts";

export function readNodeRuntimeRange(repositoryRoot: string): Range {
    const manifest = path.join(repositoryRoot, "package.json");
    const { engines } = readJsonFile(manifest, "AutoDev package manifest");
    const engine = isRecord(engines) ? engines.node : undefined;
    if (typeof engine === "string" && engine.trim()) {
        try {
            return new Range(engine);
        } catch {
            // Report the manifest field without exposing its contents.
        }
    }
    throw new ConfigError(`Invalid or missing Node.js version range in ${manifest} (engines.node).`);
}

export function requireSupportedNodeRuntime(repositoryRoot: string): void {
    const range = readNodeRuntimeRange(repositoryRoot);
    const runningVersion = process.versions.node;
    if (!range.test(runningVersion)) {
        throw new ConfigError(`AutoDev requires Node.js ${range.raw} (package.json engines.node). Found ${runningVersion}.`);
    }
}
