import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { parse } from "yaml";

import { discoverCopilotModels } from "../src/providers/copilot-models.ts";
import {
    createAntigravityModelDiscoveryAdapters,
    didRestoreProviderModelDiscoveryPersistence,
    discoverBridgeModels,
    discoverCodexModels,
    discoverMiniMaxModels,
    discoverModelApiModels,
    minimaxModelAdapter,
    modelApiModelAdapter,
    opencliModelSource,
    parseAnthropicModelList,
    parseAntigravityModelList,
    parseCodexModelList,
    parseMcodeAdvertisedModels,
    type ProviderModelDiscoveryAdapter,
    providerModelDiscoveryPersistenceSnapshot,
    ProviderModelDiscoveryService
} from "../src/providers/model-discovery.ts";
import { ProviderCooldowns } from "../src/router/cooldown/index.ts";
import { RouterPersistence } from "../src/router/persistence/index.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

const AGY_MODELS = ["gemini-3.8-flash-low\tGemini 3.8 Flash (Low)", "gpt-oss-120b-medium\tGPT OSS 120B (Medium)"].join("\n");

test("agy model parsing preserves provider IDs and labels", () => {
    assert.deepEqual(parseAntigravityModelList(AGY_MODELS), [
        {
            id: "gemini-3.8-flash-low",
            displayName: "Gemini 3.8 Flash (Low)"
        },
        {
            id: "gpt-oss-120b-medium",
            displayName: "GPT OSS 120B (Medium)"
        }
    ]);
    assert.deepEqual(parseAntigravityModelList(""), []);
});

function fakeAgy(body: string): {
    readonly env: NodeJS.ProcessEnv;
    readonly dir: string;
} {
    const directory = mkdtempSync(join(tmpdir(), "autodev-agy-"));
    const executable = join(directory, "agy");
    writeFileSync(executable, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    return {
        dir: directory,
        env: { AGY_CLI_PATH: executable, PATH: process.env.PATH ?? "" }
    };
}

async function geminiListing(
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal = new AbortController().signal,
    timeoutMs?: number
): Promise<unknown> {
    const adapter = createAntigravityModelDiscoveryAdapters(environment, timeoutMs)["antigravity-gemini"];
    try {
        return await adapter.discover(signal);
    } catch (error) {
        return error;
    }
}

test("Antigravity discovery runs agy once, shares the listing across providers, and filters per provider", async (t) => {
    const { env, dir } = fakeAgy(
        'echo run >> "$0.runs"\nsleep 0.2\nprintf "%s\\n" "gemini-3.8-flash-low	Gemini 3.8 Flash (Low)" "gpt-oss-120b-medium	GPT OSS 120B (Medium)"'
    );
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const adapters = createAntigravityModelDiscoveryAdapters(env);
    const signal = new AbortController().signal;
    const [gemini, claudeGpt] = await Promise.all([
        adapters["antigravity-gemini"].discover(signal),
        adapters["antigravity-claude-gpt"].discover(signal)
    ]);
    assert.equal(readFileSync(env.AGY_CLI_PATH + ".runs", "utf8"), "run\n");
    assert.deepEqual(gemini, [{ id: "gemini-3.8-flash-low", displayName: "Gemini 3.8 Flash (Low)" }]);
    assert.deepEqual(claudeGpt, [{ id: "gpt-oss-120b-medium", displayName: "GPT OSS 120B (Medium)" }]);
});

test("Antigravity discovery runs agy with the given env only, not the Runtime's", async (t) => {
    const { env, dir } = fakeAgy(String.raw`printf "%s\n" "gemini-3.8-flash-low	@@{AUTODEV_AGY_PROBE:-absent}"`.replace("@@", "$"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const previousProbe = process.env.AUTODEV_AGY_PROBE;
    process.env.AUTODEV_AGY_PROBE = "leaked";
    t.after(() => {
        if (previousProbe === undefined) delete process.env.AUTODEV_AGY_PROBE;
        else process.env.AUTODEV_AGY_PROBE = previousProbe;
    });
    assert.deepEqual(await geminiListing(env), [{ id: "gemini-3.8-flash-low", displayName: "absent" }]);
});

test("Antigravity discovery remains bounded when the CLI stalls", async (t) => {
    const { env, dir } = fakeAgy("exec sleep 30");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const error = await geminiListing(env, new AbortController().signal, 200);
    assert.ok(error instanceof Error);
    assert.match(error.message, /agy model discovery timed out/u);
});

test("Antigravity discovery cancels and terminates a running listing", async (t) => {
    const { env, dir } = fakeAgy("exec sleep 30");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const controller = new AbortController();
    const outcome = geminiListing(env, controller.signal);
    setTimeout(() => controller.abort(), 100).unref();
    const error = await outcome;
    assert.ok(error instanceof Error);
    assert.match(error.message, /provider model discovery was cancelled/u);
});

test("Antigravity discovery does not start agy for an already-cancelled listing", async (t) => {
    const { env, dir } = fakeAgy('echo run >> "$0.runs"');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const error = await geminiListing(env, AbortSignal.abort());
    assert.ok(error instanceof Error);
    assert.match(error.message, /provider model discovery was cancelled/u);
    assert.throws(() => readFileSync(env.AGY_CLI_PATH + ".runs"), /ENOENT/u);
});

test("Antigravity discovery rejects output over the 64 KiB bound", async (t) => {
    const { env, dir } = fakeAgy(String.raw`head -c 70000 /dev/zero | tr '\0' a`);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const error = await geminiListing(env);
    assert.ok(error instanceof Error);
    assert.match(error.message, /agy model list exceeded the response bound/u);
});

test("Antigravity discovery reports a failing exit status", async (t) => {
    const { env, dir } = fakeAgy("exit 3");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const error = await geminiListing(env);
    assert.ok(error instanceof Error);
    assert.match(error.message, /agy models exited with status 3/u);
});

test("Antigravity discovery reports an agy that cannot be started", async () => {
    const error = await geminiListing({
        AGY_CLI_PATH: "/nonexistent/autodev/agy",
        PATH: process.env.PATH ?? ""
    });
    assert.ok(error instanceof Error);
    assert.match(error.message, /agy models could not be started/u);
});

test("agy model parsing rejects malformed IDs and duplicates", () => {
    assert.throws(() => parseAntigravityModelList("invalid/id\tInvalid"), /invalid or duplicate model ID/u);
    assert.throws(() => parseAntigravityModelList("gemini-3.8-flash-low\tLow\ngemini-3.8-flash-low\tDuplicate"), /invalid or duplicate model ID/u);
});

/**
A stand-in for the packaged `mcode`: a script that starts through `env node`,
run with a PATH that names no Node, as the supervised Runtime's does.
*/
function fakeMcode(buildScript: (directory: string) => string): {
    readonly env: NodeJS.ProcessEnv;
    readonly directory: string;
    readonly cleanup: () => void;
} {
    const directory = mkdtempSync(join(tmpdir(), "autodev-mcode-discovery-test-"));
    const scriptPath = join(directory, "fake-mcode.mjs");
    writeFileSync(scriptPath, `#!/usr/bin/env node\n${buildScript(directory)}`, { mode: 0o755 });
    return {
        directory,
        env: {
            HOME: directory,
            AUTODEV_HOME: join(directory, ".autodev"),
            MCODE_BIN: scriptPath,
            PATH: "/usr/bin:/bin",
            OPENAI_API_KEY: "secret-must-not-leak",
            AUTODEV_CONTROL_API_TOKEN: "token-must-not-leak"
        },
        cleanup: () => rmSync(directory, { recursive: true, force: true })
    };
}

test("parseMcodeAdvertisedModels retains only native minimax IDs, deduplicates variants, and rejects malformed selectors", () => {
    const models = parseMcodeAdvertisedModels([
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "minimax/MiniMax-M3#thinking",
            options: [
                {
                    group: "minimax",
                    name: "MiniMax",
                    options: [
                        { value: "minimax/MiniMax-M3#none-thinking", name: "MiniMax-M3" },
                        { value: "minimax/MiniMax-M3#thinking", name: "MiniMax-M3 (Thinking)" },
                        { value: "minimax/MiniMax-M3.1-Flash#thinking", name: "MiniMax-M3.1-Flash" },
                        { value: "minimax/MiniMax-M4", name: "MiniMax-M4" }
                    ]
                },
                {
                    group: "hosted",
                    name: "Hosted",
                    options: [
                        { value: "custom_provider:lattice/gemma-4-12b", name: "Gemma" },
                        { value: "minimax_api/MiniMax-M2.7", name: "API M2.7" },
                        { value: "unqualified-entry", name: "Ignored" }
                    ]
                }
            ]
        }
    ]);
    assert.deepEqual(models, [
        { id: "MiniMax-M3", displayName: null },
        { id: "MiniMax-M3.1-Flash", displayName: null },
        { id: "MiniMax-M4", displayName: null }
    ]);

    assert.throws(() => parseMcodeAdvertisedModels([]), /did not advertise a model selector/u);
    assert.throws(
        () =>
            parseMcodeAdvertisedModels([
                {
                    id: "model",
                    name: "Model",
                    type: "select",
                    currentValue: "minimax/bad model",
                    options: [{ value: "minimax/bad model", name: "Bad" }]
                }
            ]),
        /invalid model ID/u
    );
});

test("MiniMax model discovery probes mcode acp initialize + session/new without prompting and sanitizes environment", async () => {
    const fixture = fakeMcode((directory) => {
        const observedFile = JSON.stringify(join(directory, "observed.json"));
        return String.raw`
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const observed = { args: process.argv.slice(2), methods: [], env: {
    MINIMAX_DATA_DIR: process.env.MINIMAX_DATA_DIR ?? null,
    MAVIS_REGION: process.env.MAVIS_REGION ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    AUTODEV_CONTROL_API_TOKEN: process.env.AUTODEV_CONTROL_API_TOKEN ?? null
}};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    observed.methods.push(message.method);
    if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
    } else if (message.method === "session/new") {
        writeFileSync(${observedFile}, JSON.stringify(observed));
        process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
                sessionId: "probe-session-1",
                configOptions: [{
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "minimax/MiniMax-M3#thinking",
                    options: [
                        { value: "minimax/MiniMax-M3#none-thinking", name: "M3" },
                        { value: "minimax/MiniMax-M3#thinking", name: "M3 Thinking" },
                        { value: "minimax/MiniMax-M4#thinking", name: "M4 Thinking" },
                        { value: "custom_provider:lattice/gemma-4-12b", name: "Lattice Gemma" }
                    ]
                }]
            }
        }) + "\n");
    }
});
`;
    });
    try {
        const observedFile = join(fixture.directory, "observed.json");
        const adapter = minimaxModelAdapter(fixture.env);
        assert.equal(adapter.exhaustive, true);
        const models = await adapter.discover(new AbortController().signal);
        assert.deepEqual(models, [
            { id: "MiniMax-M3", displayName: null },
            { id: "MiniMax-M4", displayName: null }
        ]);
        const observed = JSON.parse(readFileSync(observedFile, "utf8")) as {
            args: string[];
            methods: string[];
            env: Record<string, string | null>;
        };
        assert.deepEqual(observed.args, ["acp"]);
        assert.deepEqual(observed.methods, ["initialize", "session/new"]);
        assert.equal(observed.env.MINIMAX_DATA_DIR, join(fixture.directory, ".autodev", "providers", "mcode"));
        assert.equal(observed.env.MAVIS_REGION, "en");
        assert.equal(observed.env.OPENAI_API_KEY, null);
        assert.equal(observed.env.AUTODEV_CONTROL_API_TOKEN, null);
    } finally {
        fixture.cleanup();
    }
});

function latticeRoute() {
    const route = ROUTING_POLICY.providerRoute("lattice");
    assert.ok(route?.modelApi, "Lattice is a registered model-API provider");
    return route;
}

const REPOSITORY_ROOT = join(import.meta.dirname, "..", "..");

test("model-API discovery reads the account's listing from the provider's endpoint", async () => {
    const requests: Array<{ url: string; authorization: string | undefined }> = [];
    const models = await discoverModelApiModels(
        latticeRoute(),
        { LATTICE_API_KEY: "lattice-fixture-token" } as NodeJS.ProcessEnv,
        async (input, init) => {
            requests.push({
                url: String(input),
                authorization: new Headers(init?.headers).get("authorization") ?? undefined
            });
            return Response.json({
                object: "list",
                data: [
                    { id: "lattice-auto", object: "model", owned_by: "lattice-auto", route: "local", cache_policy: "disabled" },
                    { id: "gemma-4-12b", object: "model", owned_by: "lattice", route: "local" },
                    { id: "embeddings-gemma2-multimodal", object: "model", output_modalities: ["embedding"] }
                ]
            });
        }
    );
    assert.deepEqual(models, [
        { id: "lattice-auto", displayName: null },
        { id: "gemma-4-12b", displayName: null },
        { id: "embeddings-gemma2-multimodal", displayName: null }
    ]);
    assert.deepEqual(requests, [
        {
            url: "https://chat.lewd.win/v1/models",
            authorization: "Bearer lattice-fixture-token"
        }
    ]);
});

test("model-API discovery registers the routeable listing with the MiniMax Code host profile", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "autodev-model-api-discovery-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const autodevHome = join(home, ".autodev");
    const profile = join(autodevHome, "providers", "mcode-model-api");
    mkdirSync(profile, { recursive: true });
    const config = join(profile, "config.yaml");
    // A key MiniMax Code itself writes into its config survives AutoDev's reconciliation.
    writeFileSync(config, "provider: custom_provider\n");
    const operatorConfig = join(home, ".minimax", "config.yaml");
    const environment = { HOME: home, AUTODEV_HOME: autodevHome, AUTODEV_REPO_ROOT: REPOSITORY_ROOT, LATTICE_API_KEY: "fixture-secret" };
    const catalog = { ids: ["gemma-4-12b", "fresh-chat-model", "embeddings-gemma2-multimodal"] };
    const adapter = modelApiModelAdapter(latticeRoute(), environment, async () => Response.json({ data: catalog.ids.map((id) => ({ id })) }));
    const signal = new AbortController().signal;
    assert.equal(adapter.exhaustive, true);
    assert.deepEqual(
        await adapter.discover(signal),
        catalog.ids.map((id) => ({ id, displayName: null }))
    );
    const registered = () => parse(readFileSync(config, "utf8")) as Record<string, any>;
    const lattice = () => registered().custom_provider.lattice;
    assert.deepEqual(Object.keys(lattice().models), ["gemma-4-12b", "fresh-chat-model"], "embedding models are not registered");
    // A catalogued model keeps its catalogue budget; an uncatalogued one gets the provider default.
    assert.deepEqual(lattice().models["gemma-4-12b"].limit, { context: 16_384, output: 4096 });
    assert.deepEqual(lattice().models["fresh-chat-model"].limit, { context: 16_384, output: 4096 });
    assert.equal(lattice().options.apiKey, "${LATTICE_API_KEY}");
    assert.equal(registered().provider, "custom_provider");
    assert.match(registered().defaultModel, /^custom_provider:lattice\//u);
    const first = readFileSync(config, "utf8");
    assert.ok(!first.includes("fixture-secret"), "the credential is referenced, never written");
    await adapter.discover(signal);
    assert.equal(readFileSync(config, "utf8"), first, "an unchanged listing rewrites nothing");
    catalog.ids = ["next-chat-model"];
    await adapter.discover(signal);
    assert.deepEqual(Object.keys(lattice().models), ["next-chat-model"]);
    assert.equal(registered().defaultModel, "custom_provider:lattice/next-chat-model");
    assert.throws(() => readFileSync(operatorConfig), "the operator's standalone profile is never touched");
});

test("model-API discovery fails while the host profile is not installed", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "autodev-model-api-discovery-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const environment = { HOME: home, AUTODEV_HOME: join(home, ".autodev"), AUTODEV_REPO_ROOT: REPOSITORY_ROOT, LATTICE_API_KEY: "fixture-secret" };
    const adapter = modelApiModelAdapter(latticeRoute(), environment, async () => Response.json({ data: [{ id: "gemma-4-12b" }] }));
    await assert.rejects(adapter.discover(new AbortController().signal), /run the AutoDev installer/u);
});

test("model-API authentication refusal is a typed discovery failure", async () => {
    await assert.rejects(
        discoverModelApiModels(latticeRoute(), { LATTICE_API_KEY: "fixture" }, async () => new Response(null, { status: 401 })),
        { name: "ProviderSignInRequiredError", message: /HTTP 401/u }
    );
});

test("model-API discovery refuses a missing credential before network access", async () => {
    let isCalled = false;
    await assert.rejects(
        discoverModelApiModels(latticeRoute(), {} as NodeJS.ProcessEnv, async () => {
            isCalled = true;
            return Response.json({ object: "list", data: [] });
        }),
        /LATTICE_API_KEY is not configured/u
    );
    assert.equal(isCalled, false);
});

test("model-API discovery refuses a malformed listing", async () => {
    await assert.rejects(
        discoverModelApiModels(latticeRoute(), { LATTICE_API_KEY: "fixture-token" } as NodeJS.ProcessEnv, async () =>
            Response.json({ object: "list", data: [{ id: "invalid/id" }] })
        ),
        /invalid or duplicate model ID/u
    );
});

test("each opencli provider discovers its own site's models from the shared bridge", async () => {
    const requests: string[] = [];
    const listing = async (input: string | URL | Request) => {
        requests.push(String(input));
        return Response.json({
            object: "list",
            data: [
                { id: "opencli-chatgpt-advanced", object: "model" },
                { id: "opencli-gemini-3.1-pro", object: "model" },
                { id: "opencli-gemini-3.8-flash", object: "model" }
            ]
        });
    };
    assert.deepEqual((await discoverBridgeModels(opencliModelSource("opencli-gemini", {} as NodeJS.ProcessEnv), { fetchImpl: listing })).models, [
        { id: "opencli-gemini-3.1-pro", displayName: null },
        { id: "opencli-gemini-3.8-flash", displayName: null }
    ]);
    assert.deepEqual((await discoverBridgeModels(opencliModelSource("opencli-chatgpt", {} as NodeJS.ProcessEnv), { fetchImpl: listing })).models, [
        { id: "opencli-chatgpt-advanced", displayName: null }
    ]);
    // Each provider asks for its own list, so one slow site does not hold
    // the other's listing.
    assert.deepEqual(requests, [
        "http://127.0.0.1:4004/v1/models?provider=opencli-gemini",
        "http://127.0.0.1:4004/v1/models?provider=opencli-chatgpt"
    ]);
    await assert.rejects(
        discoverBridgeModels(opencliModelSource("opencli-gemini", {} as NodeJS.ProcessEnv), {
            fetchImpl: async () => Response.json({ error: "nope" }, { status: 503 })
        }),
        /opencli-gemini bridge model list returned HTTP 503/u
    );
});

test("MiniMax model discovery fails safely on missing binary, auth refusal, and cancellation", async () => {
    await assert.rejects(discoverMiniMaxModels({ MCODE_BIN: "/nonexistent/autodev/mcode", PATH: "" }), /MiniMax Code \(mcode\) is not installed/u);

    const authFailure = fakeMcode(
        () => String.raw`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
    } else if (message.method === "session/new") {
        process.stderr.write("MINIMAX_API_KEY=secret-stderr-must-not-leak\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Authentication required: Run mcode login" } }) + "\n");
    }
});
`
    );
    try {
        await assert.rejects(discoverMiniMaxModels(authFailure.env), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /MiniMax Code requires sign-in/u);
            assert.equal(error.message.includes("secret-stderr-must-not-leak"), false);
            return true;
        });
    } finally {
        authFailure.cleanup();
    }

    const internalFailure = fakeMcode(
        () => String.raw`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
    } else if (message.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Internal ACP startup failure" } }) + "\n");
    }
});
`
    );
    try {
        await assert.rejects(discoverMiniMaxModels(internalFailure.env), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, "MiniMax Code ACP refused session/new during model discovery (error -32000).");
            assert.doesNotMatch(error.message, /Internal ACP startup failure/u, "the provider's own text stays in the cause");
            assert.doesNotMatch(error.message, /requires sign-in/u);
            return true;
        });
    } finally {
        internalFailure.cleanup();
    }

    for (const stage of ["initialize", "session/new"]) {
        const crashing = fakeMcode(
            () => String.raw`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.method === ${JSON.stringify(stage)}) process.exit(3);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
});
`
        );
        try {
            await assert.rejects(discoverMiniMaxModels(crashing.env), {
                message: new RegExp(
                    String.raw`^MiniMax Code ACP (?:exited|closed its connection) at ${stage}, before advertising its model catalog\.$`,
                    "u"
                )
            });
        } finally {
            crashing.cleanup();
        }
    }

    const hanging = fakeMcode((directory) =>
        [
            'import { writeFileSync } from "node:fs";',
            "writeFileSync(" + JSON.stringify(join(directory, "pid")) + ", String(process.pid));",
            "setInterval(() => {}, 60000);"
        ].join("\n")
    );
    const controller = new AbortController();
    const pendingDiscovery = discoverMiniMaxModels(hanging.env, controller.signal);
    const processIdFile = join(hanging.directory, "pid");
    try {
        const startupDeadline = Date.now() + 5000;
        while (!existsSync(processIdFile) && Date.now() < startupDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(existsSync(processIdFile), "the ACP probe process starts before cancellation");
        controller.abort(new Error("cancelled by test"));
        await assert.rejects(pendingDiscovery);
        if (process.platform !== "win32") {
            const pid = Number(readFileSync(processIdFile, "utf8"));
            assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the ACP probe process is terminated after cancellation");
        }
    } finally {
        controller.abort();
        await Promise.allSettled([pendingDiscovery]);
        hanging.cleanup();
    }
});

test("MiniMax exhaustive discovery excludes models omitted by mcode acp before turn launch", async () => {
    const previousPersistence = providerModelDiscoveryPersistenceSnapshot();
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === "minimax")
        .map(({ id, displayName, routeability }) => ({ id, displayName, routeability }));
    didRestoreProviderModelDiscoveryPersistence(null);
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["minimax"],
        adapters: {
            minimax: {
                source: "mcode acp session/new",
                exhaustive: true,
                discover: () =>
                    Promise.resolve([
                        { id: "MiniMax-M3", displayName: null },
                        { id: "MiniMax-M4", displayName: null }
                    ])
            }
        }
    });
    try {
        const discovery = await service.refreshProvider("minimax");
        assert.equal(discovery?.status, "observed");
        if (discovery?.status !== "observed") assert.fail("expected observed minimax listing");
        const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
        for (const candidate of policy.providerIds()) {
            policy.setProviderAssignment(candidate, "subagent", {
                priority: candidate === "minimax" ? 1 : "disabled",
                model: candidate === "minimax" ? "MiniMax-M2.7" : null
            });
        }
        policy.setDiscoveredProviderModels("minimax", discovery.models, { exhaustive: true });
        assert.throws(() => policy.selectSessionCandidate("smart"), /no eligible provider/iu);
        policy.setProviderAssignment("minimax", "subagent", { priority: 1, model: "MiniMax-M3" });
        assert.equal(policy.selectSessionCandidate("smart").model, "MiniMax-M3");
    } finally {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(previousPersistence);
        ROUTING_POLICY.setDiscoveredProviderModels("minimax", previousDiscovered);
    }
});

test("Claude and Codex account model parsers share bounded entry validation", () => {
    assert.deepEqual(
        parseAnthropicModelList({
            data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }, { id: "claude-haiku-4-5" }]
        }),
        [
            { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" },
            { id: "claude-haiku-4-5", displayName: null }
        ]
    );

    const duplicateModels = [
        { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
        { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }
    ];
    assert.throws(() => parseAnthropicModelList({ data: duplicateModels }), /invalid or duplicate model ID/u);
    assert.throws(
        () =>
            parseCodexModelList({
                models: [
                    { slug: "gpt-6-luna", visibility: "list", supported_in_api: true },
                    { slug: "gpt-6-luna", visibility: "list", supported_in_api: true }
                ]
            }),
        /invalid or duplicate model ID/u
    );
});

test("Codex discovery queries the authenticated account model endpoint", async () => {
    const requests: Array<{
        url: string;
        authorization: string | null;
        accountId: string | null;
    }> = [];
    const models = await discoverCodexModels(
        async (input, init) => {
            const headers = new Headers(init?.headers);
            requests.push({
                url: String(input),
                authorization: headers.get("authorization"),
                accountId: headers.get("chatgpt-account-id")
            });
            return Response.json({
                models: [
                    {
                        slug: "gpt-6-luna",
                        display_name: "GPT-6 Luna",
                        visibility: "list",
                        supported_in_api: true
                    },
                    {
                        slug: "codex-new-account-model",
                        display_name: "New Model",
                        visibility: "list",
                        supported_in_api: true
                    }
                ]
            });
        },
        async () => ({
            token: "fixture-account-token",
            accountId: "fixture-account"
        })
    );

    assert.deepEqual(models, [
        { id: "gpt-6-luna", displayName: "GPT-6 Luna" },
        { id: "codex-new-account-model", displayName: "New Model" }
    ]);
    assert.deepEqual(requests, [
        {
            url: "https://chatgpt.com/backend-api/codex/models?client_version=0.999.0",
            authorization: "Bearer fixture-account-token",
            accountId: "fixture-account"
        }
    ]);
    assert.deepEqual(parseCodexModelList({ models: [] }), [], "an empty successful account listing is an observation");
});

/**
The account model list is filtered by the client version the caller
declares. The Runtime drives the Codex backend directly, so the installed
CLI's release is not a bound on what the Runtime can use: declaring it
hid the models the Runtime's own routing configuration selects, while the
Runtime drove them successfully all the same.
*/
test("Codex discovery does not narrow the account list by the installed CLI version", async () => {
    const requested: string[] = [];
    await discoverCodexModels(
        async (input) => {
            requested.push(new URL(String(input)).searchParams.get("client_version") ?? "");
            return Response.json({ models: [] });
        },
        async () => ({
            token: "fixture-account-token",
            accountId: "fixture-account"
        })
    );
    assert.deepEqual(requested, ["0.999.0"]);
});

/**
The account keeps platform-internal models out of a model picker and marks
the ones it does not serve through the API. Offering them as role
assignments would offer a choice the provider itself does not offer.
*/
test("Codex discovery offers only the models the account lists for a picker", () => {
    assert.deepEqual(
        parseCodexModelList({
            models: [
                { slug: "gpt-6-luna", display_name: "GPT-6 Luna", visibility: "list" },
                { slug: "gpt-reserve", visibility: "hide" },
                {
                    slug: "codex-auto-review",
                    visibility: "hide",
                    supported_in_api: true
                },
                {
                    slug: "gpt-5.6-sol",
                    display_name: "GPT-5.6 Sol",
                    visibility: "list",
                    supported_in_api: false
                }
            ]
        }),
        [{ id: "gpt-6-luna", displayName: "GPT-6 Luna" }]
    );
});

test("Codex discovery rejects malformed account listings without leaking auth", async () => {
    await assert.rejects(
        discoverCodexModels(
            async () => Response.json({ models: [{ slug: "invalid/model" }] }),
            async () => ({ token: "fixture-secret", accountId: "fixture-account" })
        ),
        /invalid or duplicate model ID/u
    );
    await assert.rejects(
        discoverCodexModels(
            async () => {
                throw new Error("network error");
            },
            async () => {
                throw new Error("invalid auth at /private/path with secret fixture-secret");
            }
        ),
        (error: Error) => {
            assert.equal(error.message, "Codex account authentication is unavailable for model discovery.");
            assert.doesNotMatch(error.message, /fixture-secret|private\/path/u);
            return true;
        }
    );
});

test("discovery snapshots distinguish observed-empty, unavailable, and unsupported routes", async () => {
    let antigravityReads = 0;
    const observedAdapter: ProviderModelDiscoveryAdapter = {
        source: "fixture provider list",
        discover: async () => {
            antigravityReads += 1;
            return parseAntigravityModelList(AGY_MODELS);
        }
    };
    const emptyAdapter: ProviderModelDiscoveryAdapter = {
        source: "empty provider list",
        discover: async () => []
    };
    const minimaxAdapter: ProviderModelDiscoveryAdapter = {
        source: "fixture MiniMax API",
        discover: async () => [{ id: "MiniMax-M3", displayName: null }]
    };
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini", "claude", "minimax", "codex"],
        adapters: {
            "antigravity-gemini": observedAdapter,
            claude: emptyAdapter,
            minimax: minimaxAdapter
        },
        now: () => new Date("2026-10-14T12:00:00.000Z")
    });

    const beforeRefresh = service.snapshot();
    assert.equal(beforeRefresh.providers[0]?.discovery.status, "unavailable");
    assert.equal(beforeRefresh.providers[2]?.discovery.status, "unavailable");
    assert.equal(beforeRefresh.providers[3]?.discovery.status, "unavailable");
    assert.equal(antigravityReads, 0, "reading the cached snapshot does not contact a provider");

    await service.refresh();
    assert.equal(antigravityReads, 1);
    const afterRefresh = service.snapshot();
    const antigravity = afterRefresh.providers.find((entry) => entry.provider === "antigravity-gemini")?.discovery;
    const claude = afterRefresh.providers.find((entry) => entry.provider === "claude")?.discovery;
    const minimax = afterRefresh.providers.find((entry) => entry.provider === "minimax")?.discovery;

    assert.equal(antigravity?.status, "observed");
    if (antigravity?.status !== "observed") {
        assert.fail("the provider listing should be observed");
    }
    assert.deepEqual(
        antigravity.models.map((model) => [model.id, model.routeability.status]),
        [
            ["gemini-3.8-flash-low", "supported"],
            ["gpt-oss-120b-medium", "unsupported"]
        ]
    );
    assert.equal(claude?.status, "observed");
    if (claude?.status !== "observed") {
        assert.fail("an empty successful listing is an observation");
    }
    assert.deepEqual(claude.models, []);
    assert.equal(minimax?.status, "observed");
    if (minimax?.status !== "observed") {
        assert.fail("the provider listing should be observed");
    }
    assert.deepEqual(minimax.models, [
        {
            id: "MiniMax-M3",
            displayName: null,
            routeability: { status: "supported" }
        }
    ]);
    assert.equal(afterRefresh.providers.find((entry) => entry.provider === "codex")?.discovery.status, "unavailable");
    service.stop();
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("a failed refresh retains the last observed list as stale, not as current", async () => {
    let isFail = false;
    const adapter: ProviderModelDiscoveryAdapter = {
        source: "fixture provider list",
        discover: async () => {
            if (isFail) throw new Error("fixture failure");
            return parseAntigravityModelList(AGY_MODELS);
        }
    };
    let now = 0;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: { "antigravity-gemini": adapter },
        now: () => new Date(Date.UTC(2026, 9, 14, 12, 0, now++))
    });

    await service.refresh();
    isFail = true;
    await service.refresh();

    const discovery = service.snapshot().providers[0]?.discovery;
    assert.equal(discovery?.status, "stale");
    if (discovery?.status !== "stale") {
        assert.fail("a failed refresh after observation must retain a stale snapshot");
    }
    assert.equal(discovery.observedAt, "2026-10-14T12:00:01.000Z");
    assert.equal(discovery.lastAttemptAt, "2026-10-14T12:00:02.000Z");
    assert.match(discovery.reason, /fixture failure/u);
    assert.equal(discovery.models.length, 2);
    service.stop();
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("restoring persisted listings drops providers that are no longer configured", () => {
    const snapshot = (provider: string) => ({
        provider,
        source: "fixture provider list",
        observedAt: "2026-10-14T12:00:00.000Z",
        lastAttemptAt: "2026-10-14T12:00:00.000Z",
        reason: null,
        models: [{ id: "gemini-3.8-flash-high", displayName: null }]
    });
    assert.equal(
        didRestoreProviderModelDiscoveryPersistence({
            schema: "autodev-provider-model-discovery-state-v1",
            providers: [snapshot("antigravity-gemini"), snapshot("retired-provider")]
        }),
        true
    );
    const persisted = providerModelDiscoveryPersistenceSnapshot() as {
        readonly providers: readonly { readonly provider: string }[];
    };
    assert.deepEqual(
        persisted.providers.map(({ provider }) => provider),
        ["antigravity-gemini"]
    );
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("listings restored after the service was built survive a failed first refresh", async () => {
    didRestoreProviderModelDiscoveryPersistence(null);
    const attempted = Promise.withResolvers<undefined>();
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: {
            "antigravity-gemini": {
                source: "fixture provider list",
                discover: async () => {
                    attempted.resolve(undefined);
                    throw new Error("fixture timeout");
                }
            }
        },
        retryBaseMs: 60_000
    });
    try {
        // A worker receives the saved state only after it built the service.
        const saved = persistedSnapshot([persistedProviderEntry()]);
        assert.equal(didRestoreProviderModelDiscoveryPersistence(saved), true);
        service.start();
        await attempted.promise;
        await service.refresh();
        const discovery = service.snapshot().providers[0]?.discovery;
        if (discovery?.status !== "stale") assert.fail(`expected the saved listing, got ${discovery?.status}`);
        assert.match(discovery.reason, /fixture timeout/u);
        assert.deepEqual(
            discovery.models.map(({ id }) => id),
            ["gemini-3.8-flash-high"]
        );
    } finally {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(null);
    }
});

/**
One provider's persisted listing, as the Runtime writes it.
*/
function persistedProviderEntry(overrides?: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return {
        provider: "antigravity-gemini",
        source: "fixture provider list",
        observedAt: "2026-10-14T12:00:00.000Z",
        lastAttemptAt: "2026-10-14T12:00:00.000Z",
        reason: null,
        models: [{ id: "gemini-3.8-flash-high", displayName: null }],
        ...overrides
    };
}

/**
The persisted snapshot, as the Runtime writes it.
*/
function persistedSnapshot(providers: readonly unknown[], overrides?: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return {
        schema: "autodev-provider-model-discovery-state-v1",
        providers,
        ...overrides
    };
}

/**
The Runtime refuses a snapshot the schema does not state.
*/
function assertSnapshotRefused(snapshot: unknown): void {
    assert.equal(didRestoreProviderModelDiscoveryPersistence(snapshot), false);
}

test("a persisted model snapshot outside the schema's own limits is refused", () => {
    const blankSource = " ".repeat(3);
    const oversizedSource = "s".repeat(129);
    const oversizedReason = "r".repeat(2049);
    const providersOverLimit = Array.from({ length: 65 }, (_unused, index) => persistedProviderEntry({ provider: `provider-${index}` }));
    const modelsOverLimit = Array.from({ length: 513 }, (_unused, index) => ({ id: `model-${index}`, displayName: null }));

    // The schema revision is the record's own name.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry()], { schema: "autodev-provider-model-discovery-state-v2" }));
    // A provider may be persisted only once.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry(), persistedProviderEntry()]));
    // A provider may list one model only once.
    assertSnapshotRefused(
        persistedSnapshot([
            persistedProviderEntry({
                models: [
                    { id: "gemini-3.8-flash-high", displayName: null },
                    { id: "gemini-3.8-flash-high", displayName: "Duplicate" }
                ]
            })
        ])
    );
    // A timestamp that only parses is not the timestamp that was written down.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ observedAt: "2026-10-14T12:00:00Z" })]));
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ lastAttemptAt: "2026-10-14T12:00:00+02:00" })]));
    // A provider id is a name, and a name is not padded with whitespace.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ provider: " antigravity-gemini" })]));
    // A source says something, and a reason says something.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ source: blankSource })]));
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ reason: "" })]));
    // A source and a reason are bounded.
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ source: oversizedSource })]));
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ reason: oversizedReason })]));
    // The snapshot holds at most 64 providers, and one provider at most 512 models.
    assertSnapshotRefused(persistedSnapshot(providersOverLimit));
    assertSnapshotRefused(persistedSnapshot([persistedProviderEntry({ models: modelsOverLimit })]));
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("a bad provider entry discards the whole persisted snapshot", () => {
    const snapshot = persistedSnapshot([
        persistedProviderEntry(),
        persistedProviderEntry({ provider: "antigravity-claude-gpt", models: [{ id: "invalid/model", displayName: null }] })
    ]);
    assert.equal(didRestoreProviderModelDiscoveryPersistence(snapshot), false);
    const persisted = providerModelDiscoveryPersistenceSnapshot() as {
        readonly providers: readonly unknown[];
    };
    assert.deepEqual(persisted.providers, []);
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("a persisted snapshot with unknown keys is read for the fields the Runtime knows", () => {
    const snapshot = persistedSnapshot(
        [
            persistedProviderEntry({
                models: [{ id: "gemini-3.8-flash-high", displayName: null, routeability: { status: "supported" } }],
                observedBy: "a newer Runtime"
            })
        ],
        { writtenBy: "a newer Runtime" }
    );
    assert.equal(didRestoreProviderModelDiscoveryPersistence(snapshot), true);
    const persisted = providerModelDiscoveryPersistenceSnapshot() as {
        readonly providers: readonly {
            readonly provider: string;
            readonly source: string;
            readonly observedAt: string;
            readonly lastAttemptAt: string;
            readonly reason: string | null;
            readonly models: readonly { readonly id: string; readonly displayName: string | null }[];
        }[];
    };
    assert.deepEqual(persisted.providers, [
        {
            provider: "antigravity-gemini",
            source: "fixture provider list",
            observedAt: "2026-10-14T12:00:00.000Z",
            lastAttemptAt: "2026-10-14T12:00:00.000Z",
            reason: null,
            models: [{ id: "gemini-3.8-flash-high", displayName: null }]
        }
    ]);
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("an empty listing keeps the provider's last non-empty models", async () => {
    didRestoreProviderModelDiscoveryPersistence(null);
    let isEmpty = false;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: {
            "antigravity-gemini": {
                source: "fixture provider list",
                discover: async () => (isEmpty ? [] : parseAntigravityModelList(AGY_MODELS))
            }
        },
        retryBaseMs: 60_000
    });
    await service.refresh();
    isEmpty = true;
    await service.refresh();
    const discovery = service.snapshot().providers[0]?.discovery;
    assert.equal(discovery?.status, "stale");
    if (discovery?.status !== "stale") assert.fail("the last listing is kept");
    assert.equal(discovery.models.length, 2);
    assert.match(discovery.reason, /listed no models/u);
    service.stop();
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("a failed listing is retried soon rather than at the next refresh interval", async () => {
    didRestoreProviderModelDiscoveryPersistence(null);
    let attempts = 0;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: {
            "antigravity-gemini": {
                source: "fixture provider list",
                discover: async () => {
                    attempts += 1;
                    // The bridge was not up yet on the first attempt.
                    if (attempts === 1) throw new Error("fetch failed");
                    return parseAntigravityModelList(AGY_MODELS);
                }
            }
        },
        refreshIntervalMs: 60 * 60_000,
        retryBaseMs: 10
    });
    service.start();
    const deadline = Date.now() + 2000;
    while (service.snapshot().providers[0]?.discovery.status !== "observed" && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.snapshot().providers[0]?.discovery.status, "observed");
    assert.equal(attempts, 2);
    service.stop();
    didRestoreProviderModelDiscoveryPersistence(null);
});

test("stopping discovery cancels a provider check and waits for its probe to clean up", async () => {
    const provider = "antigravity-gemini";
    const previousPersistence = providerModelDiscoveryPersistenceSnapshot();
    const started = Promise.withResolvers<void>();
    let isCleanedUp = false;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => [provider],
        adapters: {
            [provider]: {
                source: "fixture provider list",
                discover: async (signal) => {
                    started.resolve();
                    try {
                        return await new Promise<never>((_resolve, reject) => {
                            signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
                        });
                    } finally {
                        await delay(50);
                        isCleanedUp = true;
                    }
                }
            }
        }
    });
    try {
        const check = service.refreshProvider(provider);
        await started.promise;
        service.stop();
        assert.equal(isCleanedUp, false);
        await service.settled();
        assert.equal(isCleanedUp, true);
        await check;
    } finally {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(previousPersistence);
    }
});

test("a stopped discovery service refuses further provider refreshes", async () => {
    const provider = "antigravity-gemini";
    const previousPersistence = providerModelDiscoveryPersistenceSnapshot();
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === provider)
        .map(({ id, displayName, routeability }) => ({ id, displayName, routeability }));
    didRestoreProviderModelDiscoveryPersistence(null);
    let attempts = 0;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => [provider],
        adapters: {
            [provider]: {
                source: "fixture provider list",
                discover: async () => {
                    attempts += 1;
                    return [];
                }
            }
        }
    });

    try {
        service.stop();
        assert.equal(await service.refreshProvider(provider), null);
        await service.refresh();
        assert.equal(attempts, 0);
    } finally {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(previousPersistence);
        ROUTING_POLICY.setDiscoveredProviderModels(provider, previousDiscovered);
    }
});

test("provider discovery retries exponentially up to the refresh interval and resets after confirmation", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    didRestoreProviderModelDiscoveryPersistence(null);
    let attempts = 0;
    let shouldFail = true;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: {
            "antigravity-gemini": {
                source: "fixture provider list",
                discover: async () => {
                    attempts += 1;
                    if (shouldFail) throw new Error("fixture listing failed");
                    return parseAntigravityModelList(AGY_MODELS);
                }
            }
        },
        refreshIntervalMs: 25,
        retryBaseMs: 10
    });
    try {
        await service.refresh();
        assert.equal(attempts, 1);

        context.mock.timers.tick(9);
        assert.equal(attempts, 1);
        context.mock.timers.tick(1);
        await service.refresh();
        assert.equal(attempts, 2);

        context.mock.timers.tick(19);
        assert.equal(attempts, 2);
        context.mock.timers.tick(1);
        await service.refresh();
        assert.equal(attempts, 3);

        context.mock.timers.tick(24);
        assert.equal(attempts, 3);
        context.mock.timers.tick(1);
        await service.refresh();
        assert.equal(attempts, 4);

        context.mock.timers.tick(24);
        assert.equal(attempts, 4);
        context.mock.timers.tick(1);
        await service.refresh();
        assert.equal(attempts, 5);

        shouldFail = false;
        await service.refresh();
        assert.equal(attempts, 6);
        shouldFail = true;
        await service.refresh();
        assert.equal(attempts, 7);

        context.mock.timers.tick(9);
        assert.equal(attempts, 7);
        context.mock.timers.tick(1);
        await service.refresh();
        assert.equal(attempts, 8);
    } finally {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(null);
    }
});

test("last-known provider models survive restart as stale until a fresh listing succeeds", async (t) => {
    const provider = "antigravity-gemini";
    // The state file lives in a directory the test context owns, so a failed
    // assertion leaves nothing behind.
    const directory = temporaryDirectory(t, "autodev-provider-model-state-");
    const stateFile = join(directory, "router-state.json");
    const previousPersistence = providerModelDiscoveryPersistenceSnapshot();
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === provider)
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    didRestoreProviderModelDiscoveryPersistence(null);
    let writes = 0;
    const persistence = new RouterPersistence({
        stateFile,
        isMain: true,
        getSnapshot: () => ({
            providerModelDiscovery: providerModelDiscoveryPersistenceSnapshot()
        })
    });
    const observedAdapter: ProviderModelDiscoveryAdapter = {
        source: "fixture provider source",
        discover: async () => parseAntigravityModelList(AGY_MODELS)
    };
    const firstRuntime = new ProviderModelDiscoveryService({
        providerIds: () => [provider],
        adapters: { [provider]: observedAdapter },
        now: () => new Date("2026-10-14T12:00:00.000Z"),
        onSnapshotChanged: () => writes++
    });
    await firstRuntime.refresh();
    const persisted = providerModelDiscoveryPersistenceSnapshot();
    assert.equal(writes, 1);
    assert.match(JSON.stringify(persisted), /gemini-3.8-flash-low/u);
    assert.doesNotMatch(JSON.stringify(persisted), /routeability/u, "routeability must be recomputed from the current Runtime on restore");
    assert.doesNotMatch(JSON.stringify(persisted), /MINIMAX_API_KEY|Bearer /u);
    assert.equal(await persistence.persistNow(), true);
    const serialized = JSON.parse(readFileSync(stateFile, "utf8")) as {
        providerModelDiscovery?: unknown;
    };
    assert.deepEqual(serialized.providerModelDiscovery, persisted);
    firstRuntime.stop();

    didRestoreProviderModelDiscoveryPersistence(null);
    const restoration = new RouterPersistence({
        stateFile,
        isMain: true,
        restoreSection: (section, value) => {
            if (section === "providerModelDiscovery") {
                assert.equal(didRestoreProviderModelDiscoveryPersistence(value), true);
            }
        }
    });
    assert.equal(restoration.load(), true);
    assert.deepEqual(providerModelDiscoveryPersistenceSnapshot(), persisted);
    const failedAdapter: ProviderModelDiscoveryAdapter = {
        source: "fixture provider source",
        discover: async () => {
            throw new Error("fixture refresh timeout");
        }
    };
    const restartedRuntime = new ProviderModelDiscoveryService({
        providerIds: () => [provider],
        adapters: { [provider]: failedAdapter },
        now: () => new Date("2026-10-14T12:15:00.000Z")
    });
    const restored = restartedRuntime.snapshot().providers[0]?.discovery;
    assert.equal(restored?.status, "stale");
    if (restored?.status !== "stale") {
        assert.fail("a prior provider response must restore as stale, never observed");
    }
    assert.equal(restored.observedAt, "2026-10-14T12:00:00.000Z");
    assert.match(restored.reason, /Runtime restarted/u);
    assert.deepEqual(
        restored.models.map(({ id, routeability }) => [id, routeability.status]),
        [
            ["gemini-3.8-flash-low", "supported"],
            ["gpt-oss-120b-medium", "unsupported"]
        ]
    );

    await restartedRuntime.refresh();
    const afterFailedRefresh = restartedRuntime.snapshot().providers[0]?.discovery;
    assert.equal(afterFailedRefresh?.status, "stale");
    if (afterFailedRefresh?.status === "stale") {
        assert.match(afterFailedRefresh.reason, /fixture refresh timeout/u);
        assert.equal(afterFailedRefresh.models.length, 2);
    }

    restartedRuntime.stop();
    didRestoreProviderModelDiscoveryPersistence(previousPersistence);
    ROUTING_POLICY.setDiscoveredProviderModels(provider, previousDiscovered);
});

test("an invalid persisted model snapshot is discarded and remains unavailable", () => {
    const previousPersistence = providerModelDiscoveryPersistenceSnapshot();
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === "antigravity-gemini")
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    assert.equal(
        didRestoreProviderModelDiscoveryPersistence({
            schema: "autodev-provider-model-discovery-state-v1",
            providers: [
                {
                    provider: "antigravity-gemini",
                    source: "fixture provider source",
                    observedAt: "2026-10-14T12:00:00.000Z",
                    lastAttemptAt: "2026-10-14T12:00:00.000Z",
                    reason: null,
                    models: [{ id: "invalid/model", displayName: null }]
                }
            ]
        }),
        false
    );
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-gemini"],
        adapters: {
            "antigravity-gemini": {
                source: "fixture provider source",
                discover: async () => []
            }
        }
    });
    const discovery = service.snapshot().providers[0]?.discovery;
    assert.equal(discovery?.status, "unavailable");
    if (discovery?.status === "unavailable") {
        assert.match(discovery.reason, /persisted model snapshot was invalid/u);
    }
    service.stop();
    didRestoreProviderModelDiscoveryPersistence(previousPersistence);
    ROUTING_POLICY.setDiscoveredProviderModels("antigravity-gemini", previousDiscovered);
});

/**
A Copilot CLI in server mode: it answers framed JSON-RPC and records what it
was asked. Each answer arrives in two pieces, as a pipe may deliver it.
*/
function fakeCopilot(answers: Record<string, unknown>): {
    readonly env: NodeJS.ProcessEnv;
    readonly observed: () => unknown;
    readonly cleanup: () => void;
} {
    const directory = mkdtempSync(join(tmpdir(), "autodev-copilot-discovery-test-"));
    const program = join(directory, "fake-copilot.mjs");
    const observedFile = join(directory, "observed.json");
    writeFileSync(
        program,
        String.raw`#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const answers = ${JSON.stringify(answers)};
const observed = { args: process.argv.slice(2), methods: [], leaked: "AUTODEV_CONTROL_API_TOKEN" in process.env };
let pending = "";
process.stdin.on("data", (chunk) => {
    pending += chunk;
    for (;;) {
        const end = pending.indexOf("\r\n\r\n");
        if (end === -1) return;
        const length = Number(/Content-Length: (\d+)/.exec(pending.slice(0, end))[1]);
        if (pending.length < end + 4 + length) return;
        const message = JSON.parse(pending.slice(end + 4, end + 4 + length));
        pending = pending.slice(end + 4 + length);
        observed.methods.push(message.method);
        writeFileSync(${JSON.stringify(observedFile)}, JSON.stringify(observed));
        const answer = answers[message.method];
        if (answer === undefined) continue;
        const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer });
        const framed = "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body;
        process.stdout.write(framed.slice(0, 30));
        setTimeout(() => process.stdout.write(framed.slice(30)), 10);
    }
});
process.stdin.on("end", () => process.exit(0));
`,
        { mode: 0o755 }
    );
    return {
        env: { HOME: directory, COPILOT_BIN: program, PATH: "/usr/bin:/bin", AUTODEV_CONTROL_API_TOKEN: "token-must-not-leak" },
        observed: () => JSON.parse(readFileSync(observedFile, "utf8")),
        cleanup: () => rmSync(directory, { recursive: true, force: true })
    };
}

const COPILOT_SIGNED_IN = { "auth.getStatus": { result: { isAuthenticated: true, login: "private-login" } } };

test("Copilot discovery lists the account's own models without opening a session", async (t) => {
    const cli = fakeCopilot({
        ...COPILOT_SIGNED_IN,
        "models.list": {
            result: {
                models: [
                    { id: "auto", name: "Auto" },
                    { id: "gpt-6-luna", policy: { state: "enabled" } },
                    { id: "claude-opus-5.5", name: "Opus", policy: { state: "disabled" } }
                ]
            }
        }
    });
    t.after(cli.cleanup);
    assert.deepEqual(await discoverCopilotModels(cli.env), [
        { id: "auto", displayName: "Auto" },
        { id: "gpt-6-luna", displayName: null }
    ]);
    assert.deepEqual(cli.observed(), {
        args: ["--headless", "--stdio", "--no-auto-update"],
        methods: ["auth.getStatus", "models.list"],
        leaked: false
    });
});

test("Copilot discovery requires the authentication reply before accepting a model list", async (t) => {
    const cli = fakeCopilot({ "auth.getStatus": { id: 2, result: { models: [{ id: "auto" }] } } });
    t.after(cli.cleanup);
    await assert.rejects(discoverCopilotModels(cli.env), { message: "GitHub Copilot model discovery failed at auth.getStatus." });
    assert.deepEqual(cli.observed(), { args: ["--headless", "--stdio", "--no-auto-update"], methods: ["auth.getStatus"], leaked: false });
});

test("Copilot discovery does not replay a model request on a duplicate auth reply", async (t) => {
    const cli = fakeCopilot({ ...COPILOT_SIGNED_IN, "models.list": { id: 1, result: { isAuthenticated: true } } });
    t.after(cli.cleanup);
    await assert.rejects(discoverCopilotModels(cli.env), { message: "GitHub Copilot model discovery failed at models.list." });
    assert.deepEqual(cli.observed(), {
        args: ["--headless", "--stdio", "--no-auto-update"],
        methods: ["auth.getStatus", "models.list"],
        leaked: false
    });
});

test("Copilot discovery tells a signed-out account from a failed listing and repeats none of the CLI's text", async (t) => {
    const signedOut = fakeCopilot({ "auth.getStatus": { result: { isAuthenticated: false } } });
    t.after(signedOut.cleanup);
    assert.equal(await discoverCopilotModels(signedOut.env), "signed_out");

    const refusing = fakeCopilot({ ...COPILOT_SIGNED_IN, "models.list": { error: { code: -32_603, message: "private-login has no plan" } } });
    t.after(refusing.cleanup);
    await assert.rejects(discoverCopilotModels(refusing.env), { message: "GitHub Copilot model discovery failed at models.list." });

    const missing = join(tmpdir(), "no-such-copilot");
    await assert.rejects(discoverCopilotModels({ ...refusing.env, COPILOT_BIN: missing }), /not installed/u);
});

test("Copilot discovery stops its CLI when the listing is cancelled", async (t) => {
    const silent = fakeCopilot({});
    t.after(silent.cleanup);
    const cancellation = new AbortController();
    const listing = discoverCopilotModels(silent.env, cancellation.signal);
    setTimeout(() => cancellation.abort(new Error("stopped")), 200);
    await assert.rejects(listing, { message: "stopped" });
});

test("a bridge listing refused for a signed-out account is reported as a sign-in", async () => {
    const signIns: Array<[string, string | null]> = [];
    let isSignedIn = false;
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["opencli-gemini"],
        adapters: {
            "opencli-gemini": {
                source: "opencli-gemini bridge GET /v1/models",
                discover: () =>
                    discoverBridgeModels(opencliModelSource("opencli-gemini", {} as NodeJS.ProcessEnv), {
                        fetchImpl: async () =>
                            isSignedIn
                                ? Response.json({
                                      object: "list",
                                      data: [{ id: "opencli-gemini-3.1-pro", object: "model" }]
                                  })
                                : Response.json(
                                      {
                                          error: {
                                              type: "authentication_error",
                                              code: "sign_in_required",
                                              message: "Not logged in to gemini.google.com"
                                          }
                                      },
                                      { status: 401 }
                                  )
                    })
            }
        },
        onSignIn: (provider, detail) => {
            signIns.push([provider, detail]);
        }
    });
    try {
        const refused = await service.refreshProvider("opencli-gemini");
        assert.equal(refused?.status, "unavailable");
        assert.match(refused?.status === "unavailable" ? refused.reason : "", /Not logged in/u);
        isSignedIn = true;
        await service.refreshProvider("opencli-gemini");
        assert.deepEqual(signIns, [
            ["opencli-gemini", "Not logged in to gemini.google.com"],
            ["opencli-gemini", null]
        ]);
    } finally {
        service.stop();
    }
});

test("an exhaustive listing that omits a route's models is an observation, not a missing listing", async (t) => {
    // agy stops listing every Claude/GPT-OSS model. The shared listing is not
    // empty, so that route's empty share is what agy actually offers.
    let models = "claude-opus-5-5-high\tClaude Opus 5.5 (High)";
    const { env, dir } = fakeAgy('cat "$0.list"');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const write = () => writeFileSync(env.AGY_CLI_PATH + ".list", models + "\n");
    write();
    const adapters = createAntigravityModelDiscoveryAdapters(env);
    didRestoreProviderModelDiscoveryPersistence(null);
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["antigravity-claude-gpt"],
        adapters: { "antigravity-claude-gpt": adapters["antigravity-claude-gpt"] },
        retryBaseMs: 60_000
    });
    t.after(() => {
        service.stop();
        didRestoreProviderModelDiscoveryPersistence(null);
    });
    await service.refresh();
    models = "gemini-3.8-flash-high\tGemini 3.8 Flash (High)";
    write();
    await service.refresh();
    const discovery = service.snapshot().providers[0]?.discovery;
    assert.equal(discovery?.status, "observed");
    if (discovery?.status !== "observed") assert.fail("the empty share is observed");
    assert.deepEqual(discovery.models, []);
    // An empty listing as a whole says nothing about any route.
    models = "";
    write();
    await assert.rejects(adapters["antigravity-claude-gpt"].discover(new AbortController().signal), /listed no models/u);
});

test("allocation refuses a model a fresh exhaustive listing omits, before any launch", () => {
    // The rule is the provider's own listing contract, not a provider name.
    const provider = "minimax";
    const model = "MiniMax-M3";
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : "disabled",
            model: candidate === provider ? model : null
        });
    }
    const listed = (id: string) => ({ id, displayName: null, routeability: { status: "supported" as const } });
    // A non-exhaustive or restored listing never proves a model is gone.
    policy.setDiscoveredProviderModels(provider, [listed("MiniMax-M4")]);
    assert.equal(policy.selectSessionCandidate("smart").model, model);
    policy.setDiscoveredProviderModels(provider, [listed("MiniMax-M4")], { exhaustive: true });
    assert.throws(() => policy.selectSessionCandidate("smart"), /all eligible provider candidates|no eligible provider candidate/iu);
    policy.setDiscoveredProviderModels(provider, [listed(model)], { exhaustive: true });
    assert.equal(policy.selectSessionCandidate("smart").model, model);
});

test("model-API explicit assignments require confirmed host registration", () => {
    const provider = "lattice";
    const model = "lattice-auto";
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: { LATTICE_API_KEY: "fixture" } });
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : "disabled",
            model: candidate === provider ? model : null
        });
    }
    const candidate = { provider, model };
    const listed = [{ id: model, displayName: null, routeability: { status: "supported" as const } }];
    assert.match(policy.admissionBlocker(candidate) ?? "", /not currently confirmed/u);
    policy.setDiscoveredProviderModels(provider, listed, { status: "stale" });
    assert.match(policy.admissionBlocker(candidate) ?? "", /not currently confirmed/u);
    assert.throws(() => policy.selectSessionCandidate("smart"));
    policy.setDiscoveredProviderModels(provider, listed, { status: "observed", exhaustive: true });
    assert.equal(policy.admissionBlocker(candidate), null);
    assert.equal(policy.selectSessionCandidate("smart").model, model);
    policy.setDiscoveredProviderModels(provider, [], { status: "observed", exhaustive: true });
    assert.match(policy.admissionBlocker(candidate) ?? "", /does not offer/u);
});

test("provider-wide hard quota cooldown remains visible when discovery has no models", async () => {
    const provider = "copilot";
    const cooldowns = new ProviderCooldowns();
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { cooldown: (id, now, model) => cooldowns.get(id, now, model), quotaExclusion: () => null }
    });
    for (const candidate of policy.providerIds()) {
        policy.setProviderAssignment(candidate, "subagent", {
            priority: candidate === provider ? 1 : candidate === "codex" ? 2 : "disabled",
            model: candidate === "codex" ? "gpt-6-luna" : null
        });
    }
    policy.setDiscoveredProviderModels(provider, [], { status: "observed", exhaustive: true });
    const now = Date.now();
    const until = now + 60_000;
    cooldowns.cooldownProvider(provider, { now, failureClass: "quota_exhausted", resetsAt: new Date(until).toISOString(), structured: true });
    const observed = policy.allocationRoleVerdict("worker", {}, undefined, now).candidates.find((candidate) => candidate.provider === provider);
    assert.equal(cooldowns.get(provider, now)?.failureClass, "quota_exhausted");
    assert.deepEqual(observed, {
        provider,
        model: null,
        status: "excluded",
        reason: "quota_exhausted",
        detail: `cooling down after quota_exhausted until ${new Date(until).toISOString()}; no discovered models available`,
        cooldown: {
            kind: "hard",
            failureClass: "quota_exhausted",
            since: new Date(now).toISOString(),
            until: new Date(until).toISOString(),
            resetsAt: new Date(until).toISOString(),
            lastResortEligible: false,
            scope: "provider"
        }
    });
    assert.equal(policy.selectSessionCandidate("worker").provider, "codex");
    const readiness = await policy.inspectRoleEligibility("worker", "readiness-fixture");
    assert.deepEqual(
        readiness.candidates.find((candidate) => candidate.provider === provider),
        observed
    );
    assert.equal(readiness.capacityAvailable, true);
    assert.equal(
        policy.allocationRoleVerdict("worker", { provider: "codex" }, undefined, now).candidates.find((candidate) => candidate.provider === provider)
            ?.reason,
        "intent_mismatch"
    );
    assert.equal(
        policy
            .allocationRoleVerdict("worker", { capability: "specialized_executor" }, undefined, now)
            .candidates.find((candidate) => candidate.provider === provider)?.reason,
        "intent_mismatch"
    );
    assert.equal(
        policy
            .allocationRoleVerdict("worker", { model: "not-discovered-fixture" }, undefined, now)
            .candidates.find((candidate) => candidate.provider === provider)?.reason,
        "candidate_unavailable"
    );
    policy.setDiscoveredProviderModels(provider, [], { status: "stale" });
    assert.equal(
        policy.allocationRoleVerdict("worker", {}, undefined, now).candidates.find((candidate) => candidate.provider === provider)?.detail,
        `cooling down after quota_exhausted until ${new Date(until).toISOString()}; model discovery is stale`
    );
    const model = "gpt-5.3-codex";
    policy.setDiscoveredProviderModels(provider, [{ id: model, displayName: null, routeability: { status: "supported" } }], {
        status: "observed",
        exhaustive: true
    });
    const listed = policy.allocationRoleVerdict("worker", {}, undefined, now).candidates.find((candidate) => candidate.provider === provider);
    assert.equal(listed?.model, model);
    assert.equal(listed.reason, "quota_exhausted");
    assert.equal(policy.selectSessionCandidate("worker").provider, "codex");
    policy.setDiscoveredProviderModels(provider, [], { status: "observed", exhaustive: true });
    cooldowns.cooldownProvider(provider, { now: until + 1, failureClass: "model_unavailable", model });
    assert.equal(cooldowns.get(provider, until + 1), null, "a model-only hold never establishes a provider-wide limit");
    assert.equal(
        policy.allocationRoleVerdict("worker", {}, undefined, until + 1).candidates.find((candidate) => candidate.provider === provider)?.reason,
        "candidate_unavailable"
    );
    policy.setProviderAssignment("codex", "subagent", { priority: 2, model: null });
    policy.setDiscoveredProviderModels("codex", [], { status: "observed", exhaustive: true });
    cooldowns.cooldownProvider("codex", { now, failureClass: "quota_exhausted", resetsAt: new Date(until).toISOString(), structured: true });
    assert.equal(
        policy
            .allocationRoleVerdict("worker", { capability: "specialized_executor" }, undefined, now)
            .candidates.find((candidate) => candidate.provider === "codex")?.reason,
        "quota_exhausted"
    );
    policy.setProviderAssignment(provider, "subagent", { priority: "disabled", model: null });
    assert.equal(
        policy.allocationRoleVerdict("worker", {}, undefined, now).candidates.find((candidate) => candidate.provider === provider)?.reason,
        "provider_ineligible"
    );
});
