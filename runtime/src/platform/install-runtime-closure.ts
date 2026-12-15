/**
Exclusive-lease publication and dependency-closure pruning for installed Runtime source generations.
*/
import { closeSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import type { RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import {
    collectRuntimeDependencyClosures,
    materializeRuntimeDependencyClosure,
    referencedRuntimeDependencyClosure
} from "./runtime-dependency-closure.ts";
import { materializeRuntimeSourceGeneration } from "./runtime-source-generation.ts";

/**
The closures some retained source generation still resolves through: a
replaced generation keeps running long-lived sessions, so its closure stays
until the generation itself is collected.
*/
function referencedRuntimeDependencyClosures(codexHome: string): Set<string> {
    const referenced = new Set<string>();
    for (const name of readdirSync(codexHome)) {
        if (!name.startsWith(".src-")) continue;
        const closure = referencedRuntimeDependencyClosure(codexHome, path.join(codexHome, name, "node_modules"));
        if (closure) referenced.add(closure);
    }
    return referenced;
}

/**
Publish one Runtime source generation under an exclusive Runtime directory lease.
*/
export function publishRuntimeSourceTree(
    repositoryRoot: string,
    codexHome: string,
    buildSourceTree: (nodeModules: string) => RuntimeSourceTree,
    seedClosureFromHome?: string
): void {
    // Another installer must not collect the closure before this publication
    // creates its source generation and links the two together.
    const installLease = tryAcquireRuntimeDirectoryLease(realpathSync(codexHome), "exclusive");
    if (installLease === null) {
        throw new Error(`Another installer is publishing the Runtime tree at ${codexHome}`);
    }
    try {
        const { nodeModules } = materializeRuntimeDependencyClosure(repositoryRoot, codexHome, undefined, seedClosureFromHome);
        materializeRuntimeSourceGeneration(codexHome, buildSourceTree(nodeModules));
        collectRuntimeDependencyClosures(codexHome, referencedRuntimeDependencyClosures(codexHome));
    } finally {
        closeSync(installLease);
    }
}
