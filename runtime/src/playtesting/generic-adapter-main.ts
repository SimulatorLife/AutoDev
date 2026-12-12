/**
AutoDev's adapter entrypoint.

This is the process AutoDev's pinned adapter image runs. It reads the game's
`playtest` section from the approved checkout's `autodev.jsonc`, resolves the
game's entry module, and serves the game-adapter protocol on stdio. The game
supplies declarations and an entry module; the protocol is AutoDev's.

The checkout is located by a fixed container path rather than the process
working directory: the sandbox mounts the approved checkout read-only at a
known path, and resolving against that path is what keeps the binding inside
the approved tree.
*/
import path from "node:path";
import { pathToFileURL } from "node:url";

import { type PlaytestJsonSchema, PLAYTESTS_ADAPTER_CONTAINER_WORKSPACE, WORKSPACE_CONFIG_FILE } from "@simulatorlife/autodev-core";
import { readWorkspaceConfig } from "@simulatorlife/autodev-data/workspaces";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { resolveEntryModule } from "./entry-module-boundary.ts";
import { type GenericAdapterHostOptions, startGenericAdapterHost } from "./generic-adapter-host.ts";

export interface EntryContext {
    readonly binding: unknown;
    readonly engineBuild: string;
    readonly modes: readonly string[];
    readonly scenarioIds: readonly string[];
    readonly observationSchema: PlaytestJsonSchema;
    readonly actionSchema: PlaytestJsonSchema;
    readonly eventSchema: PlaytestJsonSchema;
}

/**
Resolve everything the host needs from the checkout's `autodev.jsonc`.

The schemas are read from the game's binding: a game declares them, and
AutoDev derives their digests. They are not invented here. The workspace
config reader bounds, validates and refuses symlinks before anything is used.
*/
export function readAdapterContext(checkoutRoot: string): EntryContext {
    const read = readWorkspaceConfig(checkoutRoot);
    if (read.status === "absent") throw new TypeError(`No ${WORKSPACE_CONFIG_FILE} at the checkout root.`);
    if (read.status === "invalid") throw new TypeError(read.message);
    const section = read.config.playtest;
    if (section === null) throw new TypeError(`${WORKSPACE_CONFIG_FILE} has no playtest section.`);
    return {
        binding: section.binding,
        engineBuild: process.env.AUTODEV_PLAYTEST_ENGINE_BUILD ?? "unpinned",
        modes: section.config.modes,
        scenarioIds: section.config.scenarios,
        observationSchema: section.binding.schemas.observation as PlaytestJsonSchema,
        actionSchema: section.binding.schemas.action as PlaytestJsonSchema,
        eventSchema: section.binding.schemas.event as PlaytestJsonSchema
    };
}

/**
Import the game's entry module and call its factory.

The module is resolved inside the approved checkout and loaded by URL, so the
sandbox's read-only checkout mount is the boundary. The boundary itself is
decided by the one owner of path containment: `resolveEntryModule`.
*/
export function createEntryLoader(checkoutRoot: string = PLAYTESTS_ADAPTER_CHECKOUT_ROOT): GenericAdapterHostOptions["loadEntry"] {
    const boundary = path.resolve(checkoutRoot);
    return async ({ entry, factory }) => {
        const resolved = resolveEntryModule(boundary, entry);
        const module: unknown = await import(/* @runtime-external-import */ pathToFileURL(resolved).href);
        if (typeof module !== "object" || module === null) {
            throw new TypeError("The entry module did not export an object.");
        }
        const create = (module as Record<string, unknown>)[factory];
        if (typeof create !== "function") {
            throw new TypeError(`The entry module does not export a factory named ${factory}.`);
        }
        const game: unknown = await create();
        if (typeof game !== "object" || game === null) {
            throw new TypeError("The entry factory did not return a game object.");
        }
        return game as Record<string, unknown>;
    };
}

/**
The container path the sandbox mounts the approved checkout at.

The adapter reads `autodev.jsonc` here, not from the process working
directory: the sandbox sets the working directory to the *game's* approved
directory, which is frequently not the checkout root, so a cwd-relative read
would miss a binding that is present.
*/
export const PLAYTESTS_ADAPTER_CHECKOUT_ROOT = PLAYTESTS_ADAPTER_CONTAINER_WORKSPACE;

/**
Overrides the checkout root. The sandbox mounts the checkout at the fixed
container path above; this lets the same entrypoint run against a checkout
somewhere else, which is how the episode test drives it without Docker.
*/
export const PLAYTESTS_ADAPTER_CHECKOUT_ROOT_ENV = "AUTODEV_ADAPTER_CHECKOUT_ROOT";

/**
Serve the protocol on stdio until the Runtime closes the stream.
*/
export async function main(): Promise<void> {
    const checkoutRoot = process.env[PLAYTESTS_ADAPTER_CHECKOUT_ROOT_ENV] ?? PLAYTESTS_ADAPTER_CHECKOUT_ROOT;
    const context = readAdapterContext(checkoutRoot);
    const host = await startGenericAdapterHost({
        ...context,
        loadEntry: createEntryLoader(checkoutRoot),
        input: process.stdin,
        output: process.stdout
    });
    try {
        await host.serve();
    } finally {
        await host.close();
    }
}

// The adapter image runs this file as its entrypoint. Without this block the
// process would import the module, export `main`, and exit — the Runtime would
// wait on a stdout that never opens rather than seeing an adapter failure.
if (isEntryPoint(import.meta.url)) {
    void main().catch((error: unknown) => {
        process.stderr.write(`autodev-playtest-adapter: ${errorMessage(error)}\n`);
        process.exitCode = 1;
    });
}
