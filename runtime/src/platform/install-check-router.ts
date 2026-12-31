/**
The installed Router's part of the read-only install check: its private ingress
files, and which releases it runs and keeps.
*/
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";

import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { isPathEntryPresent } from "../shared/path-entry.ts";
import { ingressControlTokenFile, ingressSocketDirectory, readIngressControlSecret } from "../shared/router-ingress-client.ts";
import { compareStrings } from "../shared/sorting.ts";
import { check, type RunInstallPaths } from "./install-check-tools.ts";
import { ingressGenerationsStateFile } from "./install-state.ts";
import { RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";

export function checkRouterGenerations(paths: RunInstallPaths, failures: { value: number }): void {
    const socketDirectory = ingressSocketDirectory(paths.codexHome);
    if (existsSync(socketDirectory)) {
        const stats = lstatSync(socketDirectory);
        const isPrivateDirectory = stats.isDirectory() && (stats.mode & 0o077) === 0 && (!process.getuid || stats.uid === process.getuid());
        check(`router ingress socket directory ${socketDirectory} is mode 0700`, isPrivateDirectory, failures);
        const tokenFile = ingressControlTokenFile(paths.codexHome);
        if (existsSync(tokenFile)) {
            const tokenStats = lstatSync(tokenFile);
            const isPrivateFile = tokenStats.isFile() && (tokenStats.mode & 0o077) === 0 && readIngressControlSecret(paths.codexHome) !== null;
            check("router ingress control secret is mode 0600 and valid", isPrivateFile, failures);
        }
    }

    let currentGeneration: string | null;
    try {
        currentGeneration = path.basename(readlinkSync(path.join(paths.codexHome, RUNTIME_SOURCE_LINK)));
    } catch {
        currentGeneration = null;
    }

    let active: string | null = null;
    let retiring = "none";
    let rollback = "none";
    const stateFile = ingressGenerationsStateFile(paths.codexHome);
    if (isPathEntryPresent(stateFile)) {
        try {
            const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
                activeGenerationId?: unknown;
                rollback?: { id?: unknown } | null;
                retiringGenerationIds?: unknown;
            };
            if (typeof state.activeGenerationId === "string") {
                active = state.activeGenerationId;
            }
            if (typeof state.rollback?.id === "string") {
                rollback = state.rollback.id;
            }
            if (Array.isArray(state.retiringGenerationIds) && state.retiringGenerationIds.length > 0) {
                retiring = state.retiringGenerationIds.join(",");
            }
        } catch {
            /*
      ignore unreadable state snapshot in read-only check
      */
        }
    }

    const retained = readdirSync(paths.codexHome)
        .filter((name) => name.startsWith(".src-") && !name.includes(".tmp-"))
        .sort(compareStrings);
    writeErrorLine(
        `info router generations: published=${currentGeneration ?? "none"} active=${active ?? "none"} retiring=${retiring} rollback=${rollback} retained=[${retained.join(",")}]`
    );
}
