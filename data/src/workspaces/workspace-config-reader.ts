/**
Read a workspace's tracked `autodev.jsonc` without trusting the checkout: the
file must be a regular file directly at the workspace root, is opened without
following symbolic links, must stay inside the workspace's real path, and is
bounded in size before it is parsed.

`readWorkspaceConfig` is what every consumer acts on: the whole file, every
section validated. `readWorkspaceConfigDocument` stops after JSONC parsing, for
the tools that report on or edit one section of a file whose other sections
may not validate yet.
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

export type WorkspaceConfigDocumentRead =
    | { readonly status: "absent"; readonly path: string }
    | { readonly status: "parsed"; readonly path: string; readonly text: string; readonly value: Record<string, unknown> }
    | { readonly status: "invalid"; readonly message: string };

function invalid(message: string): { readonly status: "invalid"; readonly message: string } {
    return { status: "invalid", message };
}

export function readWorkspaceConfig(workspaceRoot: string): WorkspaceConfigRead {
    const document = readWorkspaceConfigDocument(workspaceRoot);
    if (document.status !== "parsed") return document.status === "absent" ? { status: "absent" } : document;
    try {
        return { status: "valid", config: parseWorkspaceConfig(document.value) };
    } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error));
    }
}

export function readWorkspaceConfigDocument(workspaceRoot: string): WorkspaceConfigDocumentRead {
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
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent", path: file };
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
        return { status: "parsed", path: file, text, value: parseJsoncObject(text, WORKSPACE_CONFIG_FILE) };
    } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error));
    }
}
