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
import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { assertCommandCatalogueSize, parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { assertProtectedCatalogueDirectory, catalogueDigest, COMMAND_CATALOGUE_FILE, readInstalledCatalogue } from "../mcp/commands-main.ts";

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
    const checkoutPath = path.join(repositoryRoot, "config", COMMAND_CATALOGUE_FILE);
    assertCommandCatalogueSize(statSync(checkoutPath).size);
    const content = readFileSync(checkoutPath, "utf8");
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
Reject known invalid destinations before publication. write-file-atomic
resolves an existing target's realpath, so the same guard also runs immediately
before each write.
*/
function assertCatalogueDestination(installedPath: string): void {
    const directory = path.dirname(installedPath);
    for (const candidate of [directory, installedPath]) {
        try {
            const stat = lstatSync(candidate);
            if (stat.isSymbolicLink()) {
                throw new Error(`Refusing to install the command catalogue through a symbolic link: ${candidate}`);
            }
            if (candidate === directory ? !stat.isDirectory() : !stat.isFile()) {
                throw new Error(`Refusing to install the command catalogue at an invalid destination: ${candidate}`);
            }
            if (candidate === directory) assertProtectedCatalogueDirectory(directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
}

/**
Install the checkout's catalogue into each Runtime home. A home that already
serves this revision is left untouched, so an unchanged catalogue never
revokes a session. Validate the catalogue and all changed destinations before
writing any home; later I/O failure is still not a cross-home transaction.
*/
export function installCommandCatalogue(repositoryRoot: string, runtimeHomes: readonly string[]): readonly InstalledCommandCatalogue[] {
    const content = readCheckoutCommandCatalogue(repositoryRoot);
    const digest = catalogueDigest(content);
    const destinations = Array.from(new Set(runtimeHomes.map((home) => path.resolve(home))), (home) => ({
        digest,
        path: installedCommandCataloguePath(home),
        requiresWrite: installedCommandCatalogueDigest(home) !== digest
    }));
    for (const destination of destinations) {
        if (destination.requiresWrite) assertCatalogueDestination(destination.path);
    }
    // Prepare every protected parent before publishing any revision. Do not
    // silently chmod an existing unsafe directory or depend on the caller's umask.
    for (const destination of destinations) {
        if (!destination.requiresWrite) continue;
        const directory = path.dirname(destination.path);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        assertProtectedCatalogueDirectory(directory);
    }
    return destinations.map(({ requiresWrite, ...destination }) => {
        if (requiresWrite) {
            assertCatalogueDestination(destination.path);
            atomicWriteSync(destination.path, content, { mode: 0o644 });
        }
        return destination;
    });
}
