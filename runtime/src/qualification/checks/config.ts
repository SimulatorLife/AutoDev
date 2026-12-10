/**
The config area: the consumer configuration, the workspace catalogue and the
installed execution contract.

Each of these is a canonical source with its own reader. The checks read them
through those readers rather than parsing the files themselves, so a change to
a source's shape is a change to one reader and not to every consumer.
*/
import { existsSync } from "node:fs";
import path from "node:path";

import { readConsumerConfig, readWorkspaceCatalogFile } from "@simulatorlife/autodev-data";
import { resolveWorkspaceCatalogFilePath } from "@simulatorlife/autodev-data";

import { blocked, failed, passed, untested, type QualificationCheck } from "../types.ts";

export const configChecks: readonly QualificationCheck[] = [
    {
        id: "config.consumer",
        area: "config",
        title: "The consumer configuration is valid",
        run: async (context) => {
            const read = readConsumerConfig({
                environment: context.environment,
                home: context.home
            });
            if (read.status === "valid") {
                return passed(`The consumer configuration is valid (revision ${read.revision}).`);
            }
            if (read.status === "invalid") {
                return failed(
                    `The consumer configuration is invalid: ${read.reason}`,
                    "Fix the consumer configuration, or run `pnpm autodev -- config init` to rewrite it."
                );
            }
            return blocked(read.reason, "Run `pnpm autodev -- config init` to create the consumer configuration.");
        }
    },
    {
        id: "config.workspaces",
        area: "config",
        title: "The workspace catalogue is readable",
        run: async (context) => {
            const catalogPath = resolveWorkspaceCatalogFilePath(context.repositoryRoot, context.environment, context.home);
            const read = readWorkspaceCatalogFile(catalogPath);
            if (read.status !== "valid") {
                return failed(`The workspace catalogue at ${catalogPath} is ${read.status}: ${read.reason ?? "no reason was reported"}`);
            }
            const enabled = read.workspaces.filter((workspace) => workspace.enabled).length;
            return passed(`The workspace catalogue holds ${String(read.workspaces.length)} workspaces (${String(enabled)} enabled).`);
        }
    },
    {
        id: "config.execution-contract",
        area: "config",
        title: "The installed execution contract is present",
        run: async (context) => {
            const contract = path.join(context.codexHome, "config", "execution-contract.json");
            if (!existsSync(contract)) {
                return failed(
                    `The installed execution contract is missing: ${contract}`,
                    "Install the Runtime so the execution contract is materialized."
                );
            }
            return passed(`The installed execution contract is at ${contract}.`);
        }
    },
    {
        id: "config.goal-store",
        area: "config",
        title: "The goal store directory is readable",
        run: async (context) => {
            const store = path.join(context.codexHome, "mcp-gateway", "goals");
            if (!existsSync(store)) {
                return untested(`No goal store has been created at ${store}.`);
            }
            return passed(`The goal store is at ${store}.`);
        }
    }
];
