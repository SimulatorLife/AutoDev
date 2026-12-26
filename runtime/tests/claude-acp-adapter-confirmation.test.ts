import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import type { SessionConfigOption } from "@agentclientprotocol/sdk";

import { temporaryDirectory } from "./support/temporary-directory.ts";

const exactModel = "claude-opus-4-8";
const newestModel = "claude-opus-5-5";
const row = { value: "opus", displayName: "Opus", description: "", resolvedModel: newestModel };
const requireFromRuntime = createRequire(import.meta.url);
const adapterManifest = requireFromRuntime.resolve("@agentclientprotocol/claude-agent-acp/package.json");
const adapterRoot = path.dirname(adapterManifest);
const requireFromAdapter = createRequire(adapterManifest);
const sdkPath = requireFromAdapter.resolve("@anthropic-ai/claude-agent-sdk");

interface Query {
    initializationResult(): Promise<unknown>;
    setModel(model: string): Promise<void>;
    close(): void | Promise<void>;
}

interface NativeSdk {
    query(options: {
        prompt: AsyncGenerator<never>;
        options: {
            pathToClaudeCodeExecutable: string;
            cwd: string;
            tools: readonly string[];
            settingSources: readonly string[];
            abortController: AbortController;
            env: Record<string, string>;
        };
    }): Query;
}

interface Session {
    query: Query;
    configOptions: SessionConfigOption[];
    modelInfos: (typeof row)[];
    modelsNarrowedByGateway: boolean;
}

interface ConfigRequest {
    sessionId: string;
    configId: string;
    value: string;
    type?: "id";
    _meta?: { autodev: { requireExactModel: true } };
}

interface V1Fixture {
    sessions: Record<string, Session>;
    applyConfigOptionValue(id: string, session: Session, configId: string, value: string): Promise<void>;
}

interface V2Fixture {
    session: Session;
    modelInfos: (typeof row)[];
    passUnlistedModels: boolean;
    recordModel(value: string): Promise<void>;
}

interface V1Adapter {
    ClaudeAcpAgent: {
        prototype: { selectSessionConfigOption: (this: V1Fixture, request: ConfigRequest) => Promise<{ configOptions: SessionConfigOption[] }> };
    };
}

interface V2Adapter {
    SessionConfig: { prototype: { apply: (this: V2Fixture, request: ConfigRequest) => Promise<void> } };
}

interface V2Protocol {
    v2ConfigOptions(options: SessionConfigOption[]): Omit<SessionConfigOption, "id">[];
}

function modelOption(value: string): SessionConfigOption {
    return { id: "model", name: "Model", category: "model", type: "select", currentValue: value, options: [{ value, name: value }] };
}

/**
A fake CLI subprocess speaks the pinned native SDK's real control protocol.
No task prompt, provider endpoint or credentials are involved. Its applied
model can disagree with the requested value, or be absent entirely.
*/
function writeNativeCli(file: string): void {
    writeFileSync(
        file,
        String.raw`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
let model = "claude-opus-5-5";
function respond(request, body) {
    process.stdout.write(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:request.request_id,response:body}})+"\n");
}
readline.createInterface({input:process.stdin}).on("line", line => {
    const request = JSON.parse(line);
    if (request.type !== "control_request") return;
    const control = request.request;
    fs.appendFileSync(process.env.AUTODEV_FAKE_CLI_LOG, JSON.stringify({subtype:control.subtype,model:control.model??null})+"\n");
    switch (control.subtype) {
        case "initialize": return respond(request,{commands:[],models:[{value:"opus",displayName:"Opus",description:""}],account:{}});
        case "set_model": model=control.model;return respond(request,{});
        case "get_settings": return respond(request,{effective:{},applied:{model:process.env.AUTODEV_FAKE_CLI_MODE==="absent"?undefined:process.env.AUTODEV_FAKE_CLI_MODE==="mismatch"?"claude-opus-5-5":model}});
        default: return respond(request,{});
    }
});`,
        { mode: 0o755 }
    );
}

async function* pausedPrompt(signal: AbortSignal): AsyncGenerator<never> {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    yield* [];
}

async function invoke(version: "v1" | "v2", query: Query, model: string, isNarrowed: boolean, requiresExactModel: boolean) {
    const session: Session = { query, configOptions: [modelOption("opus")], modelInfos: [row], modelsNarrowedByGateway: isNarrowed };
    const request: ConfigRequest = {
        sessionId: "fixture",
        configId: "model",
        value: model,
        ...(requiresExactModel && { _meta: { autodev: { requireExactModel: true } } })
    };
    // Exercise the real v1/v2 selection methods and the real SDK query. Only
    // unrelated model-mode/effort rebuilding is stubbed to reflect the new
    // exact model; the verified marker must originate in the adapter itself.
    if (version === "v1") {
        const { ClaudeAcpAgent } = (await import(pathToFileURL(path.join(adapterRoot, "dist/v1/acp-agent.js")).href)) as V1Adapter;
        const self: V1Fixture = {
            sessions: { fixture: session },
            applyConfigOptionValue: async (_id, state, _configId, value) => {
                state.configOptions = [modelOption(value)];
            }
        };
        const result = await ClaudeAcpAgent.prototype.selectSessionConfigOption.call(self, request);
        return result.configOptions;
    }
    const { SessionConfig } = (await import(pathToFileURL(path.join(adapterRoot, "dist/v2/config.js")).href)) as V2Adapter;
    const { v2ConfigOptions } = (await import(pathToFileURL(path.join(adapterRoot, "dist/v2/session-requests.js")).href)) as V2Protocol;
    const self: V2Fixture = {
        session,
        modelInfos: [row],
        passUnlistedModels: !isNarrowed,
        recordModel: async (value) => {
            session.configOptions = [modelOption(value)];
        }
    };
    await SessionConfig.prototype.apply.call(self, { ...request, type: "id" });
    return v2ConfigOptions(session.configOptions);
}

for (const version of ["v1", "v2"] as const) {
    for (const scenario of ["exact", "context", "absent", "mismatch", "narrowed", "ordinary"] as const) {
        test(
            `patched Claude ACP ${version} exact native model: ${scenario}`,
            { skip: process.platform === "win32" && "the recording CLI is a POSIX executable script" },
            async (t) => {
                const directory = temporaryDirectory(t, "autodev-claude-native-model-");
                const cli = path.join(directory, "claude.cjs");
                const log = path.join(directory, "control.jsonl");
                writeNativeCli(cli);
                writeFileSync(log, "");
                const controller = new AbortController();
                const { query: createQuery } = (await import(pathToFileURL(sdkPath).href)) as NativeSdk;
                const query = createQuery({
                    prompt: pausedPrompt(controller.signal),
                    options: {
                        pathToClaudeCodeExecutable: cli,
                        cwd: directory,
                        tools: [],
                        settingSources: [],
                        abortController: controller,
                        env: {
                            PATH: process.env.PATH ?? "",
                            HOME: directory,
                            AUTODEV_FAKE_CLI_LOG: log,
                            AUTODEV_FAKE_CLI_MODE: scenario,
                            CLAUDE_CODE_OAUTH_TOKEN: "fixture-only"
                        }
                    }
                });
                const model = scenario === "context" ? `${exactModel}[1m]` : exactModel;
                try {
                    await query.initializationResult();
                    const selection = invoke(version, query, model, scenario === "narrowed", scenario !== "ordinary");
                    if (["absent", "mismatch", "narrowed"].includes(scenario)) {
                        await assert.rejects(selection, /did not report the exact requested model|exact model is not selectable/u);
                    } else {
                        const current = (await selection)[0];
                        assert.ok(current?.type === "select");
                        if (scenario === "ordinary") {
                            assert.equal(current.currentValue, "opus");
                            assert.equal(current._meta, undefined);
                        } else {
                            assert.equal(current.currentValue, model);
                            assert.deepEqual(current._meta?.autodev, { appliedModel: model, source: "cli_get_settings" });
                        }
                    }
                    const calls = readFileSync(log, "utf8")
                        .trim()
                        .split("\n")
                        .map((line) => JSON.parse(line) as { subtype: string; model: string | null });
                    assert.deepEqual(
                        calls.map(({ subtype }) => subtype),
                        scenario === "narrowed"
                            ? ["initialize"]
                            : scenario === "ordinary"
                              ? ["initialize", "set_model"]
                              : ["initialize", "set_model", "get_settings"]
                    );
                    if (scenario !== "narrowed") assert.equal(calls[1]?.model, scenario === "ordinary" ? "opus" : model);
                } finally {
                    controller.abort();
                    await query.close();
                }
            }
        );
    }
}
