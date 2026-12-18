import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

/**
The patch files `pnpm-workspace.yaml` applies to installed packages.
*/
function workspacePatchFiles(): string[] {
    const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
    return Array.from(workspace.matchAll(/:\s+(patches\/\S+\.patch)$/gmu), (match) => match[1] as string);
}

/**
The old and new line counts in the body of the hunk whose header is at
`header`, and the index of the first line after that body.
*/
function countHunk(lines: readonly string[], header: number): { oldCount: number; newCount: number; end: number } {
    let oldCount = 0;
    let newCount = 0;
    let cursor = header + 1;
    for (; cursor < lines.length; cursor += 1) {
        const marker = (lines[cursor] as string).charAt(0);
        if (marker === "\\") continue;
        if (marker === "+") newCount += 1;
        else if (marker === "-") oldCount += 1;
        else if (marker === " ") {
            oldCount += 1;
            newCount += 1;
        } else return { oldCount, newCount, end: cursor };
    }
    return { oldCount, newCount, end: cursor };
}

/**
The count a hunk header range such as `12,4` or `12` states.
*/
function rangeCount(range: string): number {
    const [, count = "1"] = range.split(",", 2);
    return Number(count);
}

/**
Every hunk whose body does not hold the old and new line counts its header
states.

pnpm refuses the whole install on such a hunk ("hunk header does not match
hunk"), while `git apply` accepts some of them, so a hand-edited patch can
apply in a scratch checkout and still break `pnpm install` for everyone.
*/
function miscountedHunks(patch: string): string[] {
    const lines = patch.split("\n");
    const problems: string[] = [];
    let index = 0;
    while (index < lines.length) {
        const header = /^@@ -(\S+) \+(\S+) @@/u.exec(lines[index] as string);
        if (header === null) {
            index += 1;
            continue;
        }
        const expectedOld = rangeCount(header[1] as string);
        const expectedNew = rangeCount(header[2] as string);
        const { oldCount, newCount, end } = countHunk(lines, index);
        if (oldCount !== expectedOld || newCount !== expectedNew) {
            problems.push(`line ${index + 1}: ${lines[index]} has -${oldCount} +${newCount}, header says -${expectedOld} +${expectedNew}`);
        }
        index = end;
    }
    return problems;
}

test("every workspace patch has hunk headers that match their hunks", () => {
    const files = workspacePatchFiles();
    assert.ok(files.length > 0, "pnpm-workspace.yaml names patch files");
    for (const file of files) {
        const patch = readFileSync(join(root, file), "utf8");
        assert.deepEqual(miscountedHunks(patch), [], `${file} has miscounted hunks`);
    }
});

test("a hunk with more lines than its header states is reported", () => {
    const patch = ["diff --git a/f.js b/f.js", "--- a/f.js", "+++ b/f.js", "@@ -1,2 +1,2 @@", " a", "-b", "+c", "+d", ""].join("\n");
    assert.deepEqual(miscountedHunks(patch), ["line 4: @@ -1,2 +1,2 @@ has -2 +3, header says -2 +2"]);
});
