import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { toMultilineBlockComments } from "../scripts/operation-types-formatting.ts";

const COMMAND_EXECUTION_TASK_OPERATIONS = ["execution_get", "execution_result", "execution_list", "execution_cancel"] as const;

const generatorScriptPath = fileURLToPath(new URL("../scripts/generate-operation-types.ts", import.meta.url));
const generatedTypesPath = fileURLToPath(new URL("../console/src/lib/server/operations-openapi.ts", import.meta.url));

test("toMultilineBlockComments normalizes single-line and asterisk-prefixed JSDoc comments", () => {
    const input = [
        "    /** Single line comment. */",
        "    readonly a: string;",
        "    /**",
        "     * First line.",
        "     * Second line.",
        "     */",
        "    readonly b: number;"
    ].join("\n");

    const expected = [
        "    /**",
        "    Single line comment.",
        "    */",
        "    readonly a: string;",
        "    /**",
        "    First line.",
        "    Second line.",
        "    */",
        "    readonly b: number;"
    ].join("\n");

    assert.equal(toMultilineBlockComments(input), expected);
});

test("generated Incur OpenAPI types are fresh, LF-only, and reproducible from another working directory", () => {
    const sanitizedEnvironment: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith("AUTODEV_")) continue;
        sanitizedEnvironment[key] = value;
    }
    sanitizedEnvironment.TZ = "UTC";

    const generated = execFileSync(process.execPath, [generatorScriptPath, "--stdout"], {
        cwd: tmpdir(),
        env: sanitizedEnvironment,
        encoding: "utf8",
        maxBuffer: 50 * 1024 * 1024
    });
    const committed = readFileSync(generatedTypesPath, "utf8");

    assert.equal(generated.includes("\r"), false, "generated OpenAPI types must use LF line endings");
    assert.equal(committed.includes("\r"), false, "committed OpenAPI types must use LF line endings");
    for (const operation of COMMAND_EXECUTION_TASK_OPERATIONS) {
        assert.ok(
            generated.includes(`"/command-execution-tasks/${operation}": {`),
            `generated OpenAPI types must include /command-execution-tasks/${operation}`
        );
    }
    assert.equal(committed, generated, "committed Incur OpenAPI types are stale; run pnpm generate:operation-types");
});
