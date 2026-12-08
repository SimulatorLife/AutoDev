import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";

import { parseRuleSyncSubagent, type RuleSyncSubagent } from "./subagent-parser.ts";

export * from "./subagent-parser.ts";

const SUBAGENT_FILE_EXTENSION = ".md";

/**
Read one role from a `.rulesync/subagents` directory.
*/
export function readRuleSyncSubagent(directory: string, name: string): RuleSyncSubagent {
    return parseRuleSyncSubagent(name, readFileSync(path.join(directory, `${name}${SUBAGENT_FILE_EXTENSION}`), "utf8"));
}

/**
Read every role in a `.rulesync/subagents` directory, ordered by name.
*/
export function readRuleSyncSubagents(directory: string): RuleSyncSubagent[] {
    return readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(SUBAGENT_FILE_EXTENSION))
        .map((entry) => entry.name.slice(0, -SUBAGENT_FILE_EXTENSION.length))
        .sort(compareStrings)
        .map((name) => readRuleSyncSubagent(directory, name));
}
