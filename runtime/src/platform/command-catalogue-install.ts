/**
Install the Commands MCP catalogue into the Runtime homes that serve it.

`config/commands.json` in the checkout is the catalogue's source. The Commands
MCP never reads it there: it reads the installed copy in each Runtime home's
own configuration, outside every workspace, so a live edit to the checkout
changes nothing until the installer runs. Every install installs the
checkout's catalogue as it stands; there is no separate approval step.

The copy is installed when the installation is activated, beside the gateway
reconcile and service restart. A catalogue change revokes the Commands
sessions admitted under the previous revision, and activation is the moment
those sessions are restarted anyway. A `run_script` install therefore never
revokes itself: its activation runs after the install command has settled.
*/
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { catalogueDigest, COMMAND_CATALOGUE_FILE, readInstalledCatalogue } from "../mcp/commands-main.ts";

/**
The installed catalogue's path in a Runtime home.
*/
export function installedCommandCataloguePath(runtimeHome: string): string {
    return path.join(runtimeHome, "config", COMMAND_CATALOGUE_FILE);
}

/**
The checkout's catalogue, validated. An invalid catalogue is never installed.
*/
export function readCheckoutCommandCatalogue(repositoryRoot: string): string {
    const content = readFileSync(path.join(repositoryRoot, "config", COMMAND_CATALOGUE_FILE), "utf8");
    parseCommandCatalogueText(content);
    return content;
}

/**
The digest of the catalogue installed in a Runtime home -- the revision its
Commands MCP serves -- or null when it has none the Commands MCP would accept.
*/
export function installedCommandCatalogueDigest(runtimeHome: string): string | null {
    try {
        const content = readInstalledCatalogue(installedCommandCataloguePath(runtimeHome));
        parseCommandCatalogueText(content);
        return catalogueDigest(content);
    } catch {
        return null;
    }
}

export interface InstalledCommandCatalogue {
    readonly digest: string;
    readonly path: string;
}

/**
Install the checkout's catalogue into each Runtime home. A home that already
serves this revision is left untouched, so an unchanged catalogue never
revokes a session. The catalogue is validated before any home is written.
*/
export function installCommandCatalogue(repositoryRoot: string, runtimeHomes: readonly string[]): readonly InstalledCommandCatalogue[] {
    const content = readCheckoutCommandCatalogue(repositoryRoot);
    const digest = catalogueDigest(content);
    return Array.from(new Set(runtimeHomes.map((home) => path.resolve(home))), (home) => {
        const installedPath = installedCommandCataloguePath(home);
        if (installedCommandCatalogueDigest(home) === digest) return { digest, path: installedPath };
        // write-file-atomic resolves an existing target's realpath. Never
        // write the catalogue through a symbolic link, which the Commands MCP
        // would refuse to read anyway.
        for (const candidate of [path.dirname(installedPath), installedPath]) {
            try {
                if (lstatSync(candidate).isSymbolicLink()) {
                    throw new Error(`Refusing to install the command catalogue through a symbolic link: ${candidate}`);
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }
        atomicWriteSync(installedPath, content, { mode: 0o644 });
        return { digest, path: installedPath };
    });
}
