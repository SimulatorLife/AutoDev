/**
Edit a workspace's `autodev.jsonc` in place, one JSON path at a time.

Edits go through `jsonc-parser`'s `modify`/`applyEdits`, so every comment,
every other section and the file's formatting survive: a tool that owns one
section never rewrites the rest. A missing file is created with only the
schema declaration before the edits apply. The result is written atomically
and is not validated here; the caller checks the section it wrote.
*/
import { WORKSPACE_CONFIG_FILE, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";
import { applyEdits, type JSONPath, modify } from "jsonc-parser";

import { atomicWriteSync } from "../files/atomic-write.ts";
import { readWorkspaceConfigDocument } from "./workspace-config-reader.ts";

export interface WorkspaceConfigEdit {
    readonly path: JSONPath;
    readonly value: unknown;
}

const FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" } as const;

function newWorkspaceConfigText(): string {
    return `${JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA }, null, 2)}\n`;
}

export function editWorkspaceConfig(workspaceRoot: string, edits: readonly WorkspaceConfigEdit[]): void {
    const document = readWorkspaceConfigDocument(workspaceRoot);
    if (document.status === "invalid") throw new TypeError(document.message);
    let text = document.status === "parsed" ? document.text : newWorkspaceConfigText();
    for (const edit of edits) {
        text = applyEdits(text, modify(text, edit.path, edit.value, { formattingOptions: FORMATTING }));
    }
    if (document.status === "parsed" && text === document.text) return;
    try {
        atomicWriteSync(document.path, text);
    } catch (error) {
        throw new Error(`${WORKSPACE_CONFIG_FILE} could not be written.`, { cause: error });
    }
}
