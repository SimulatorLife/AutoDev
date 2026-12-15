/**
Build AutoDev's playtest adapter image.

The adapter is AutoDev's protocol code (`playtesting/generic-adapter-main.ts`),
so it runs from AutoDev's own image rather than each game's. This bundles the
adapter and the AutoDev modules it imports into one self-contained ES module.
That file is copied to the path every approval names
(`PLAYTESTS_GENERIC_ADAPTER_COMMAND`) on a digest-pinned Node base image.
The result is tagged `autodev-playtest-adapter:<bundle digest>` and `:latest`.

The printed image ID is what a Workspaces playtest approval pins as its
`adapterImageDigest`. A rebuilt adapter therefore needs a new approval.

Usage: node runtime/src/cli/playtest-adapter-image.ts [--bundle-only <out.js>]
*/
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { PLAYTESTS_GENERIC_ADAPTER_COMMAND } from "@simulatorlife/autodev-core";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { commandFailureMessage, runCheckedCommandSync, runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";
import { build } from "esbuild";

import { PLAYTESTS_ADAPTER_CHECKOUT_ROOT_ENV } from "../playtesting/generic-adapter-main.ts";

/**
The adapter's base image, pinned by digest so a rebuild of unchanged source
yields the same runtime.
*/
export const PLAYTEST_ADAPTER_BASE_IMAGE = "node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e";

export const PLAYTEST_ADAPTER_IMAGE_REPOSITORY = "autodev-playtest-adapter";

const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;

const ADAPTER_SOURCE = path.resolve(import.meta.dirname, "..", "playtesting", "generic-adapter-main.ts");

/**
Bundle the adapter into one executable ES module. Node built-ins stay
external. The game's entry module is loaded at run time from the mounted
checkout, so it is never part of the bundle.
*/
export async function bundlePlaytestAdapter(outputFile: string): Promise<void> {
    const result = await build({
        entryPoints: [ADAPTER_SOURCE],
        outfile: outputFile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node26",
        packages: "bundle",
        // Prefer each package's ES module build: CommonJS builds such as
        // jsonc-parser's load their own parts through dynamic `require`
        // calls a bundle cannot satisfy.
        mainFields: ["module", "main"],
        legalComments: "none",
        logLevel: "silent",
        banner: {
            // A CommonJS dependency bundled into ESM still calls `require` for
            // Node built-ins.
            js: "#!/usr/bin/env node\nimport { createRequire as __autodevCreateRequire } from 'node:module';\nconst require = __autodevCreateRequire(import.meta.url);"
        }
    });
    if (result.errors.length > 0) throw new Error(result.errors.map((error) => error.text).join("\n"));
    chmodSync(outputFile, 0o755);
}

/**
Start the bundle once against an empty checkout and require that the only
thing it does is the adapter's own refusal. In a single-file bundle every
module shares one `import.meta.url`, so a bundled module with its own
"was I run directly" check would also run at startup. This catches that
before an image is ever tagged.
*/
export function assertAdapterBundleStartsCleanly(bundle: string): void {
    const emptyCheckout = mkdtempSync(path.join(tmpdir(), "autodev-playtest-adapter-checkout-"));
    try {
        const result = runCommandSync(process.execPath, [bundle], {
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin", [PLAYTESTS_ADAPTER_CHECKOUT_ROOT_ENV]: emptyCheckout },
            stdio: ["ignore", "pipe", "pipe"],
            timeoutMs: 30_000
        });
        const lines = result.stderr.trim().split("\n");
        if (result.status !== 1 || result.stdout !== "" || lines.length !== 1 || !lines[0]!.startsWith("autodev-playtest-adapter: ")) {
            throw new Error(`The adapter bundle did not start as the adapter alone:\n${commandFailureMessage(process.execPath, [bundle], result)}`);
        }
    } finally {
        rmSync(emptyCheckout, { recursive: true, force: true });
    }
}

/**
The image recipe: the bundle at the approved command path, the checkout's
mount point as the working directory, nothing else.
*/
export function playtestAdapterDockerfile(): string {
    const command = PLAYTESTS_GENERIC_ADAPTER_COMMAND[0]!;
    return [
        `FROM ${PLAYTEST_ADAPTER_BASE_IMAGE}`,
        `COPY --chmod=0755 main.js ${command}`,
        "WORKDIR /workspace",
        `ENTRYPOINT [${JSON.stringify(command)}]`,
        ""
    ].join("\n");
}

/**
Build and tag the image, returning its image ID (`sha256:...`).
*/
export async function buildPlaytestAdapterImage(): Promise<{ readonly imageId: string; readonly tag: string }> {
    const context = mkdtempSync(path.join(tmpdir(), "autodev-playtest-adapter-"));
    try {
        const bundle = path.join(context, "main.js");
        await bundlePlaytestAdapter(bundle);
        assertAdapterBundleStartsCleanly(bundle);
        writeFileSync(path.join(context, "Dockerfile"), playtestAdapterDockerfile());
        const bundleDigest = createHash("sha256").update(readFileSync(bundle)).digest("hex").slice(0, 16);
        const tag = `${PLAYTEST_ADAPTER_IMAGE_REPOSITORY}:${bundleDigest}`;
        runCheckedCommandSync("docker", ["build", "--quiet", "--tag", tag, "--tag", `${PLAYTEST_ADAPTER_IMAGE_REPOSITORY}:latest`, context]);
        const imageId = runCheckedCommandSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag]).trim();
        if (!IMAGE_ID_PATTERN.test(imageId)) throw new Error(`Unexpected image ID for ${tag}: ${imageId}`);
        return { imageId, tag };
    } finally {
        rmSync(context, { recursive: true, force: true });
    }
}

async function buildFromArguments(argv: readonly string[]): Promise<number> {
    try {
        if (argv[0] === "--bundle-only") {
            if (!argv[1] || argv.length !== 2) throw new Error("usage: playtest-adapter-image.ts [--bundle-only <out.js>]");
            await bundlePlaytestAdapter(path.resolve(argv[1]));
            assertAdapterBundleStartsCleanly(path.resolve(argv[1]));
            writeLine(path.resolve(argv[1]));
            return 0;
        }
        if (argv.length > 0) throw new Error("usage: playtest-adapter-image.ts [--bundle-only <out.js>]");
        const { imageId, tag } = await buildPlaytestAdapterImage();
        writeLine(`built ${tag}`);
        writeLine(`adapterImageDigest: ${imageId}`);
        return 0;
    } catch (error) {
        writeErrorLine(`playtest adapter image: ${errorMessage(error)}`);
        return 1;
    }
}

async function runEntryPoint(argv: readonly string[]): Promise<void> {
    process.exitCode = await buildFromArguments(argv);
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint(process.argv.slice(2));
}
