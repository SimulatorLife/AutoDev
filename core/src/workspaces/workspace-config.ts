/**
A workspace's own AutoDev configuration: one tracked `autodev.jsonc` at the
workspace root.

Everything a repository says about how AutoDev may interact with it lives in
this one file, one section per feature, and each feature validates its own
section. Generated or scratch content never belongs here; that goes under the
git-ignorable `.autodev/` directory.

A section grants nothing on its own: every capability a section declares is
activated only by the matching operator approval Workspaces stores outside the
repository.
*/
import { isRecord } from "../shared/object-guards.ts";
import { parseWorkspaceCommandsSection, type WorkspaceCommandsSection } from "./command-scripts.ts";
import { parseWorkspacePlaytestSection, type WorkspacePlaytestSection } from "./playtest-section.ts";

export const WORKSPACE_CONFIG_FILE = "autodev.jsonc";
export const WORKSPACE_CONFIG_SCHEMA = "autodev-workspace-config-v1" as const;
/**
Upper bound on the file the Runtime will read.
*/
export const MAX_WORKSPACE_CONFIG_BYTES = 1024 * 1024;

export interface WorkspaceConfig {
    readonly schema: typeof WORKSPACE_CONFIG_SCHEMA;
    readonly commands: WorkspaceCommandsSection | null;
    readonly playtest: WorkspacePlaytestSection | null;
}

const SECTIONS = ["commands", "playtest"] as const;

/**
Validate a parsed `autodev.jsonc` object. Unknown sections are refused so a
misspelled section fails instead of silently configuring nothing, and an
invalid section makes the whole file invalid rather than being skipped.
*/
export function parseWorkspaceConfig(value: unknown): WorkspaceConfig {
    if (!isRecord(value)) throw new TypeError(`${WORKSPACE_CONFIG_FILE} must contain an object.`);
    const unknown = Object.keys(value).find((key) => key !== "schema" && !(SECTIONS as readonly string[]).includes(key));
    if (unknown !== undefined) throw new TypeError(`${WORKSPACE_CONFIG_FILE} has an unknown section: ${unknown}.`);
    if (value.schema !== WORKSPACE_CONFIG_SCHEMA) {
        throw new TypeError(`${WORKSPACE_CONFIG_FILE} must declare "schema": "${WORKSPACE_CONFIG_SCHEMA}".`);
    }
    return {
        schema: WORKSPACE_CONFIG_SCHEMA,
        commands: value.commands === undefined ? null : parseWorkspaceCommandsSection(value.commands),
        playtest: value.playtest === undefined ? null : parseWorkspacePlaytestSection(value.playtest)
    };
}
