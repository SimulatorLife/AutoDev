import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import openapiTS, { astToString, type SchemaObject } from "openapi-typescript";
import { format, resolveConfig } from "prettier";
import ts from "typescript";

import { createAutoDevelopmentCli } from "../runtime/src/operations/autodev.ts";
import { toMultilineBlockComments } from "./operation-types-formatting.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecursiveJsonValueSchema(schema: SchemaObject, path: string | undefined): boolean {
    const componentName = path?.split("/").at(-1);
    const variants = (schema as SchemaObject & { anyOf?: unknown[] }).anyOf;
    if (!componentName || !Array.isArray(variants)) return false;

    const selfReference = `#/components/schemas/${componentName}`;
    const hasScalar = (type: string) => variants.some((variant) => isRecord(variant) && variant.type === type);
    const hasRecursiveArray = variants.some(
        (variant) => isRecord(variant) && variant.type === "array" && isRecord(variant.items) && variant.items.$ref === selfReference
    );
    const hasRecursiveObject = variants.some(
        (variant) =>
            isRecord(variant) &&
            variant.type === "object" &&
            isRecord(variant.additionalProperties) &&
            variant.additionalProperties.$ref === selfReference
    );

    return hasScalar("null") && hasScalar("boolean") && hasScalar("number") && hasScalar("string") && hasRecursiveArray && hasRecursiveObject;
}

const cli = createAutoDevelopmentCli({ environment: {} });
const response = await cli.fetch(new Request("http://autodev.local/openapi.json"));

if (!response.ok) {
    throw new Error(`Incur OpenAPI generation failed with HTTP ${response.status}.`);
}

const jsonValueType = 'import type { PlaytestJsonValue } from "@simulatorlife/autodev-core";\n\nexport type JsonValue = PlaytestJsonValue;';
const outputPath = fileURLToPath(new URL("../console/src/lib/server/operations-openapi.ts", import.meta.url));
const specification = (await response.json()) as Parameters<typeof openapiTS>[0];
const generatedTypes = await openapiTS(specification, {
    ...(Object.entries(specification.components?.schemas ?? {}).some(([name, schema]) =>
        isRecursiveJsonValueSchema(schema as SchemaObject, `#/components/schemas/${name}`)
    ) && { inject: jsonValueType }),
    transform(schema, { path }) {
        return isRecursiveJsonValueSchema(schema, path) ? ts.factory.createTypeReferenceNode("JsonValue") : undefined;
    }
});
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
