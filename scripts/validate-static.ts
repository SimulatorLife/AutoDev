/**
Repository-owned, cross-platform workflow and shell validation.
Resolve published entry points instead of PATH or platform-specific shims.
*/
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { binaryPath } from "@kjanat/rshellcheck";
import { compareStrings } from "@simulatorlife/autodev-core";

const root = path.resolve(import.meta.dirname, "..");

function actionlintEntry(): string {
    const manifest = import.meta.resolve("@kjanat/actionlint/package.json");
    const { bin } = JSON.parse(readFileSync(new URL(manifest), "utf8"));
    return fileURLToPath(new URL(bin.actionlint, manifest));
}

function shellScripts(): string[] {
    return readdirSync(path.join(root, "scripts"), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".sh"))
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort(compareStrings);
}

function run(executable: string, arguments_: string[]) {
    const result = spawnSync(executable, arguments_, { cwd: root, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    return result.status ?? 1;
}

const [mode, ...paths] = process.argv.slice(2);
const files = paths.map((file) => path.resolve(file));
if (mode === "workflow") {
    // actionlint spawns the native ShellCheck executable itself. A pnpm
    // .cmd shim is not a native executable on Windows.
    process.exitCode = run(process.execPath, [actionlintEntry(), `-shellcheck=${binaryPath()}`, ...files]);
} else if (mode === "shell") {
    const selected = files.length > 0 ? files : shellScripts();
    if (selected.length === 0) throw new Error("No shell scripts to validate");
    process.exitCode = run(binaryPath(), ["--severity=warning", ...selected]);
} else {
    throw new Error("Expected workflow or shell validation");
}
