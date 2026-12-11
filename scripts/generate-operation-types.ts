import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import openapiTS, { astToString } from "openapi-typescript";
import { format, resolveConfig } from "prettier";

import { createAutoDevelopmentCli } from "../runtime/src/operations/autodev.ts";
import { toMultilineBlockComments } from "./operation-types-formatting.ts";

const outputPath = fileURLToPath(new URL("../console/src/lib/server/operations-openapi.ts", import.meta.url));
const cli = createAutoDevelopmentCli({ environment: {} });
const response = await cli.fetch(new Request("http://autodev.local/openapi.json"));

if (!response.ok) {
    throw new Error(`Incur OpenAPI generation failed with HTTP ${response.status}.`);
}

const specification = (await response.json()) as Parameters<typeof openapiTS>[0];
const generatedTypes = await openapiTS(specification);
const generatedComments = toMultilineBlockComments(astToString(generatedTypes));
const formattingConfig = (await resolveConfig(outputPath)) ?? {};
const generated = await format(`// Generated from Incur's OpenAPI document. Do not edit directly.\n\n${generatedComments}`, {
    ...formattingConfig,
    filepath: outputPath
});

if (process.argv.includes("--stdout")) {
    process.stdout.write(generated);
} else if (process.argv.includes("--check")) {
    let current: string;
    try {
        current = await readFile(outputPath, "utf8");
    } catch {
        throw new Error("The generated Incur OpenAPI types are missing. Run pnpm generate:operation-types.");
    }
    if (current !== generated) {
        throw new Error("The generated Incur OpenAPI types are stale. Run pnpm generate:operation-types.");
    }
} else {
    await writeFile(outputPath, generated);
}
