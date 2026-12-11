/**
Read a workspace's tracked `autodev.jsonc` without trusting the checkout: the
file must be a regular file directly at the workspace root, is opened without
following symbolic links, must stay inside the workspace's real path, and is
bounded in size before it is parsed.
*/
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { MAX_WORKSPACE_CONFIG_BYTES, parseWorkspaceConfig, WORKSPACE_CONFIG_FILE, type WorkspaceConfig } from "@simulatorlife/autodev-core";

import { parseJsoncObject } from "../files/jsonc.ts";
import { isPathWithin } from "../files/path-containment.ts";

export type WorkspaceConfigRead =
    | { readonly status: "absent" }
    | { readonly status: "valid"; readonly config: WorkspaceConfig }
    | { readonly status: "invalid"; readonly message: string };

function invalid(message: string): WorkspaceConfigRead {
    return { status: "invalid", message };
}

export function readWorkspaceConfig(workspaceRoot: string): WorkspaceConfigRead {
    let root: string;
    try {
        root = realpathSync(workspaceRoot);
    } catch {
        return invalid("The workspace root could not be resolved.");
    }
    const file = path.join(root, WORKSPACE_CONFIG_FILE);
    let entry: ReturnType<typeof lstatSync>;
    try {
        entry = lstatSync(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent" };
        return invalid(`${WORKSPACE_CONFIG_FILE} could not be inspected.`);
    }
    if (entry.isSymbolicLink() || !entry.isFile()) return invalid(`${WORKSPACE_CONFIG_FILE} must be a regular file, not a symbolic link.`);
    let descriptor: number;
    try {
        if (!isPathWithin(root, realpathSync(file))) return invalid(`${WORKSPACE_CONFIG_FILE} resolves outside the workspace.`);
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
        return invalid(`${WORKSPACE_CONFIG_FILE} could not be opened safely.`);
    }
    let text: string;
    try {
        const opened = fstatSync(descriptor);
        if (!opened.isFile()) return invalid(`${WORKSPACE_CONFIG_FILE} is not a regular file.`);
        if (opened.size > MAX_WORKSPACE_CONFIG_BYTES) return invalid(`${WORKSPACE_CONFIG_FILE} exceeds ${MAX_WORKSPACE_CONFIG_BYTES} bytes.`);
        text = readFileSync(descriptor, "utf8");
    } catch {
        return invalid(`${WORKSPACE_CONFIG_FILE} could not be read.`);
    } finally {
        closeSync(descriptor);
    }
    try {
        return { status: "valid", config: parseWorkspaceConfig(parseJsoncObject(text, WORKSPACE_CONFIG_FILE)) };
    } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error));
    }
}
