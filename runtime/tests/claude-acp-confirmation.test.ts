import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION, RequestError, type SessionConfigOption } from "@agentclientprotocol/sdk";

import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { AcpTurnFailure } from "../src/xacpx/acp-errors.ts";
import { closeLiveAcpSession, connectLiveAcpSession } from "../src/xacpx/acp-session-connect.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

ensureLocalAdmission(process.env.CODEX_HOME!);

const MODEL = "claude-opus-4-8";

function modelOption(value: string, name = value, description = ""): SessionConfigOption {
    return { id: "model", name: "Model", category: "model", type: "select", currentValue: value, options: [{ value, name, description }] };
}

function verifiedModel(appliedModel = MODEL, source = "cli_get_settings"): SessionConfigOption {
    return { ...modelOption(MODEL), _meta: { autodev: { source, appliedModel } } };
}

const scenarios: {
    name: string;
    initial: SessionConfigOption[] | undefined;
    answer: SessionConfigOption[] | undefined;
    expected: string | null;
    requests: string[];
}[] = [
    { name: "missing configOptions", initial: undefined, answer: undefined, expected: "model_not_offered", requests: [] },
    { name: "empty configOptions", initial: [], answer: undefined, expected: "model_not_offered", requests: [] },
    {
        name: "unrelated effort option only",
        initial: [{ id: "effort", name: "Effort", type: "select" as const, currentValue: "high", options: [{ value: "high", name: "High" }] }],
        answer: undefined,
        expected: "model_not_offered",
        requests: []
    },
    {
        name: "unversioned family alias",
        initial: [modelOption("default")],
        answer: [modelOption("opus")],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "contradictory versioned alias",
        initial: [modelOption("default")],
        answer: [modelOption("opus", "Opus", "Claude Opus 5.5")],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "friendly versioned label still not an exact id",
        initial: [modelOption("default")],
        answer: [modelOption("opus[1m]", "Opus 4.8")],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "exact initial model still needs a fresh proof",
        initial: [modelOption(MODEL)],
        answer: [verifiedModel()],
        expected: null,
        requests: [MODEL]
    },
    {
        name: "stale initial proof and request echo",
        initial: [verifiedModel()],
        answer: [modelOption(MODEL)],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "proof on an unrelated effort option",
        initial: [modelOption("default")],
        answer: [modelOption(MODEL), { ...verifiedModel(), id: "effort", category: "thought_level" as const }],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "wrong proof source",
        initial: [modelOption("default")],
        answer: [verifiedModel(MODEL, "request_echo")],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    {
        name: "contradictory actual model proof",
        initial: [modelOption("default")],
        answer: [verifiedModel("claude-opus-5-5")],
        expected: "model_not_confirmed",
        requests: [MODEL]
    },
    { name: "exact model confirmed after selection", initial: [modelOption("default")], answer: [verifiedModel()], expected: null, requests: [MODEL] }
];

for (const scenario of scenarios) {
    test(`Claude ACP model admission: ${scenario.name}`, async (t) => {
        const cwd = temporaryDirectory(t, "autodev-claude-confirmation-");
        const systemPrompt = "Read-only test role.";
        const sessionId = "claude-confirmation-fixture";
        const launch = buildAcpProviderLaunchSpec({
            provider: "claude",
            role: "explorer",
            model: MODEL,
            cwd,
            systemPrompt,
            sessionId,
            env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "fixture-only" }
        });
        let prompts = 0;
        const requests: unknown[] = [];
        const transport = () => ({
            target: new AgentApp({ name: "offline-exact-model-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId,
                    ...(scenario.initial !== undefined && { configOptions: [...scenario.initial] })
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
                    requests.push(params.value);
                    assert.deepEqual(params._meta?.autodev, { requireExactModel: true });
                    return { configOptions: [...(scenario.answer ?? [])] };
                })
                .onRequest(AGENT_METHODS.session_prompt, async () => {
                    prompts += 1;
                    return { stopReason: "end_turn" as const };
                })
                .onRequest(AGENT_METHODS.session_close, async () => ({})),
            close: async () => {}
        });
        const prompt = async () => {
            const session = await connectLiveAcpSession(
                { sessionId, role: "explorer", cwd, systemPrompt, promptOrTask: "Fixture" },
                launch,
                transport
            );
            try {
                await session.activeSession.prompt("Fixture only");
                assert.equal(session.servedModel, MODEL);
            } finally {
                await closeLiveAcpSession(session);
            }
        };
        if (scenario.expected === null) await prompt();
        else await assert.rejects(prompt(), { message: `ACP startup rejected at configuration (${scenario.expected}); executor settled.` });
        assert.equal(prompts, scenario.expected === null ? 1 : 0);
        assert.deepEqual(requests, scenario.requests);
    });
}

for (const [name, refusal, failureClass] of [
    [
        "the session cannot use the model",
        RequestError.invalidParams(undefined, `Invalid value for config option model: ${MODEL}. This model isn't available for your account`),
        "invalid_model"
    ],
    [
        "sign-in expired during the check",
        new Error("Unable to validate model: OAuth refresh token is no longer valid; run /login to re-authenticate"),
        "authentication"
    ],
    ["credentials refused", new Error("Unable to validate model: Authentication failed. Please check your API credentials."), "authentication"],
    ["check rate limited", new Error("Unable to validate model: rate limit exceeded"), "throttled"],
    ["check unreachable", new Error("Unable to validate model: Network error. Please check your internet connection"), "unavailable"]
] as const) {
    test(`Claude ACP model selection failure: ${name}`, async (t) => {
        const cwd = temporaryDirectory(t, "autodev-claude-model-check-");
        const sessionId = "claude-model-check-fixture";
        const systemPrompt = "Read-only test role.";
        const launch = buildAcpProviderLaunchSpec({
            provider: "claude",
            role: "explorer",
            model: MODEL,
            cwd,
            systemPrompt,
            sessionId,
            env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "fixture-only" }
        });
        const connection = connectLiveAcpSession({ sessionId, role: "explorer", cwd, systemPrompt, promptOrTask: "Fixture" }, launch, () => ({
            target: new AgentApp({ name: "offline-model-check-fixture" })
                .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId, configOptions: [modelOption("default")] }))
                .onRequest(AGENT_METHODS.session_set_config_option, async () => {
                    throw refusal;
                })
                .onRequest(AGENT_METHODS.session_close, async () => ({})),
            close: async () => {}
        }));
        await assert.rejects(connection, (error: unknown) => {
            assert.ok(error instanceof AcpTurnFailure);
            assert.equal(error.failureClass, failureClass);
            assert.doesNotMatch(error.message, /OAuth|credentials|\/login/u);
            return true;
        });
    });
}
