import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { type OpencliRoleTaskSpec, OpencliRoleTurnRejected } from "../src/providers/opencli-role.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import type { SessionTurnResult } from "../src/xacpx/acp-errors.ts";
import { didHandleAcpRoute } from "../src/xacpx/http.ts";
import { installControlApiCredential } from "./support/control-api-harness.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOKEN = "t".repeat(64);
ensureLocalAdmission(process.env.CODEX_HOME!);
const EXACT = { provider: "opencli-chatgpt", model: "opencli-chatgpt-balanced" };

test(
    "authenticated root-only exact intent reaches the real session manager without bypassing selection or mutating priorities",
    { timeout: 30_000 },
    async () => {
        const policy = createSeededRoutingPolicy();
        policy.setDiscoveredProviderModels(
            "opencli-chatgpt",
            [
                { id: "opencli-chatgpt-advanced", displayName: "Advanced", routeability: { status: "supported" } },
                { id: "opencli-chatgpt-balanced", displayName: "Balanced", routeability: { status: "supported" } }
            ],
            { status: "observed" }
        );
        for (const provider of policy.providerIds()) policy.setProviderAssignment(provider, "orchestrator", { priority: "disabled", model: null });
        policy.setProviderAssignment("claude", "orchestrator", { priority: 1, model: "sonnet" });
        policy.setProviderAssignment("opencli-chatgpt", "orchestrator", { priority: 2, model: "opencli-chatgpt-advanced" });
        policy.setProviderLimits(EXACT.provider, { acrossSessions: 1, perSession: null });
        const original = structuredClone(policy.config);
        const acpPrompts: string[] = [];
        const opencliTasks: OpencliRoleTaskSpec[] = [];
        const manager = createScriptedAcpManager(
            async (prompt) => {
                acpPrompts.push(prompt);
                return "DEFAULT_OK";
            },
            {
                policy,
                opencliRunner: async (task) => {
                    opencliTasks.push(task);
                    if (task.prompt.includes("DISABLED_MODEL")) {
                        throw new OpencliRoleTurnRejected("ChatGPT model selection is disabled for Balanced.", "MODEL_UNAVAILABLE", null, {
                            settled: true,
                            settlementReason: "rejected_before_start"
                        });
                    }
                    if (task.prompt.includes("SLIDER_REFUSAL")) {
                        throw new OpencliRoleTurnRejected("Could not focus the ChatGPT reasoning slider.", "PRE_SUBMIT_REJECTED", null, {
                            settled: true,
                            settlementReason: "rejected_before_start"
                        });
                    }
                    if (task.prompt.includes("HIDDEN_BROWSER")) {
                        throw new OpencliRoleTurnRejected(
                            "Native input requires a visible browser page; input was not dispatched.",
                            "NATIVE_INPUT_HIDDEN",
                            null,
                            {
                                settled: true,
                                settlementReason: "rejected_before_start"
                            }
                        );
                    }
                    if (task.prompt.includes("SAFE_REFUSAL")) {
                        throw new OpencliRoleTurnRejected("proved pre-submit refusal", "AUTH_REQUIRED", null, {
                            settled: true,
                            settlementReason: "rejected_before_start"
                        });
                    }
                    if (task.prompt.includes("AFTER_SUBMISSION_FAILURE")) {
                        throw new OpencliCommandError("post-submit failure", "COMMAND_EXEC", null, {
                            settled: true,
                            settlementReason: "provider_failed"
                        });
                    }
                    return { outputText: "EXACT_OK", exitCode: 0, conversationId: "fixture-chat-" + opencliTasks.length, phases: null };
                }
            }
        );

        const originals = Object.fromEntries(
            ["AUTODEV_CONTROL_API_TOKEN", "AUTODEV_CONTROL_OPERATORS", "AUTODEV_CONTROL_VIEWERS", "AUTODEV_CONTROL_HOST_ADMINS"].map((k) => [
                k,
                process.env[k]
            ])
        );
        Object.assign(process.env, {
            AUTODEV_CONTROL_API_TOKEN: TOKEN,
            AUTODEV_CONTROL_OPERATORS: "owner",
            AUTODEV_CONTROL_VIEWERS: "viewer",
            AUTODEV_CONTROL_HOST_ADMINS: "host-admin"
        });
        const server = createServer(async (request, response) => {
            const handled = await didHandleAcpRoute(request, response, new URL(request.url ?? "/", "http://127.0.0.1").pathname, manager);
            if (!handled) response.writeHead(404).end();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/acp/sessions";
        const body = { role: "orchestrator", cwd: REPO_ROOT, promptOrTask: "READ_ONLY" };
        const owner = { authorization: "Bearer " + TOKEN, "x-autodev-actor": "owner" };
        const post = async <T = SessionTurnResult>(id: string, data: object, headers: Record<string, string> = {}) => {
            const response = await fetch(base, {
                method: "POST",
                headers: { "content-type": "application/json", "x-autodev-session-id": id, ...headers },
                body: JSON.stringify(data)
            });
            return { status: response.status, body: (await response.json()) as T };
        };
        try {
            const constrained = { ...body, rootRoutingIntent: EXACT };
            assert.equal((await post("no-auth", constrained)).status, 401);
            assert.equal((await post("actor-missing", constrained, { authorization: owner.authorization })).status, 401);
            const restoreWithoutCredential = installControlApiCredential({ token: "" });
            try {
                assert.equal((await post("unconfigured-auth", constrained, owner)).status, 503);
            } finally {
                restoreWithoutCredential();
            }
            assert.equal((await post("bad-auth", constrained, { ...owner, authorization: "Bearer not-the-token" })).status, 401);
            assert.equal((await post("viewer", constrained, { ...owner, "x-autodev-actor": "viewer" })).status, 403);
            assert.equal((await post("host-only", constrained, { ...owner, "x-autodev-actor": "host-admin" })).status, 403);
            assert.equal((await post("unknown", constrained, { ...owner, "x-autodev-actor": "unknown" })).status, 403);
            for (const invalid of [
                { ...constrained, parentSessionId: "another-root" },
                { ...constrained, role: "explorer" },
                { ...constrained, rootRoutingIntent: { model: "opencli-chatgpt-balanced" } },
                { ...constrained, rootRoutingIntent: { ...EXACT, bypassQuota: true } },
                { ...constrained, routingConstraint: EXACT },
                { ...body, routingConstraint: EXACT },
                { ...constrained, prompt: "conflicting prompt" }
            ])
                assert.equal((await post("invalid", invalid, owner)).status, 400);
            assert.equal(opencliTasks.length, 0);
            assert.equal(acpPrompts.length, 0);
            assert.deepEqual(manager.listPinnedSessions(), []);

            const defaultRoot = await post("default-root", body);
            assert.equal(defaultRoot.status, 200, JSON.stringify(defaultRoot.body));
            assert.equal(defaultRoot.body.session.provider, "claude");
            assert.equal(defaultRoot.body.outputText, "DEFAULT_OK");

            const exactRoot = await post("exact-root", constrained, owner);
            assert.equal(exactRoot.status, 200, JSON.stringify(exactRoot.body));
            assert.equal(exactRoot.body.kind, "opencli");
            assert.equal(exactRoot.body.session.parentSessionId, null);
            assert.deepEqual({ provider: exactRoot.body.session.provider, model: exactRoot.body.session.model }, EXACT);
            assert.equal(exactRoot.body.outputText, "EXACT_OK");
            assert.equal(opencliTasks[0]?.role, "orchestrator");
            assert.equal(opencliTasks[0]?.mcpApp, "AutoDev");
            assert.ok(opencliTasks[0]?.roleBinding, "native root role binding is still required");
            assert.equal(opencliTasks[0]?.sessionId, "exact-root");
            assert.equal(opencliTasks[0]?.coordinatorSession, "exact-root");

            assert.equal((await post("exact-root", constrained, owner)).status, 409);
            assert.equal(opencliTasks.length, 1);
            assert.equal(acpPrompts.length, 1);

            const providerOnly = await post("provider-only", { ...body, rootRoutingIntent: { provider: EXACT.provider } }, owner);
            assert.equal(providerOnly.status, 200, JSON.stringify(providerOnly.body));
            assert.equal(providerOnly.body.session.model, "opencli-chatgpt-advanced");
            assert.deepEqual(policy.config, original);

            policy.setModelEnabled(EXACT.provider, EXACT.model, false);
            assert.equal((await post("disabled-model", constrained, owner)).status, 400);
            policy.setModelEnabled(EXACT.provider, EXACT.model, true);
            policy.setProviderAssignment(EXACT.provider, "orchestrator", { priority: "disabled", model: null });
            assert.equal((await post("disabled-provider", constrained, owner)).status, 400);
            policy.setProviderAssignment(EXACT.provider, "orchestrator", { priority: 2, model: "opencli-chatgpt-advanced" });
            COOLDOWNS.cooldownProvider(EXACT.provider, {
                failureClass: "quota_exhausted",
                resetsAt: new Date(Date.now() + 60_000).toISOString(),
                structured: true
            });
            const quota = await post<{ error: string }>("quota", constrained, owner);
            assert.equal(quota.status, 400);
            assert.match(quota.body.error, /cooling down/u);
            assert.equal(
                policy.allocationRoleVerdict("orchestrator", EXACT).candidates.find((candidate) => candidate.provider === EXACT.provider)?.reason,
                "quota_exhausted"
            );
            COOLDOWNS.clear(EXACT.provider);
            const held = await policy.reserveManagedTurn(EXACT, "orchestrator", "already-running", "another-session");
            try {
                const capacity = await post<{ error: string }>("capacity", constrained, owner);
                assert.equal(capacity.status, 400);
                assert.match(capacity.body.error, /agent_limit_across_sessions/u);
                const full = (await manager.providerInventory("orchestrator")).providers.find(({ id }) => id === EXACT.provider);
                assert.equal(full?.eligibility.status, "excluded", "the provider list agrees with admission");
                assert.equal(full.eligibility.reason, "agent_limit_across_sessions");
                assert.equal(full.effective, null);
            } finally {
                await held.release(true);
            }
            assert.equal(opencliTasks.length, 2);
            assert.equal(acpPrompts.length, 1);

            const hidden = await post("hidden-browser", { ...constrained, promptOrTask: "HIDDEN_BROWSER" }, owner);
            assert.equal(hidden.status, 400);
            assert.equal(opencliTasks.pop()?.sessionId, "hidden-browser");
            assert.equal(acpPrompts.length, 1, "a rejected exact browser request cannot substitute another provider");
            assert.equal(COOLDOWNS.get(EXACT.provider), null, "local browser visibility is not a provider outage");
            assert.equal(COOLDOWNS.get(EXACT.provider, Date.now(), EXACT.model), null, "the selected model remains available");
            assert.match(JSON.stringify(hidden.body), /visible browser page/u);

            const safe = await post("safe-refused", { ...constrained, promptOrTask: "SAFE_REFUSAL" }, owner);
            assert.equal(safe.status, 400);
            assert.equal(opencliTasks.length, 3, "one exact attempt, not another model or provider");
            assert.equal(acpPrompts.length, 1);
            assert.equal(COOLDOWNS.get(EXACT.provider)?.failureClass, "sign_in_required", "a signed-out site is not an outage");
            COOLDOWNS.clear(EXACT.provider);
            const after = await post("after-submit", { ...constrained, promptOrTask: "AFTER_SUBMISSION_FAILURE" }, owner);
            assert.equal(after.status, 400);
            assert.equal(opencliTasks.length, 4, "a post-submit failure is not replayed");
            assert.equal(acpPrompts.length, 1);
            assert.equal(COOLDOWNS.get(EXACT.provider)?.failureClass, "upstream_error", "a failure after submission holds the provider");
            COOLDOWNS.clear(EXACT.provider);
            const disabled = await post("disabled-model", { ...constrained, promptOrTask: "DISABLED_MODEL" }, owner);
            assert.equal(disabled.status, 400);
            assert.equal(COOLDOWNS.get(EXACT.provider, Date.now(), EXACT.model)?.failureClass, "model_unavailable");
            assert.equal(COOLDOWNS.get(EXACT.provider, Date.now(), "opencli-chatgpt-advanced"), null);
            assert.match(policy.allocationBlocker(EXACT)?.detail ?? "", /model selection is disabled/u);
            const blocked = await post("disabled-again", constrained, owner);
            assert.equal(blocked.status, 400);
            assert.equal(opencliTasks.length, 5, "the known disabled model was not launched again");
            assert.equal(acpPrompts.length, 1);
            COOLDOWNS.clear(EXACT.provider);
            const slider = await post("slider-refused", { ...constrained, promptOrTask: "SLIDER_REFUSAL" }, owner);
            assert.equal(slider.status, 400);
            assert.equal(opencliTasks.pop()?.sessionId, "slider-refused");
            assert.equal(acpPrompts.length, 1, "the exact model was not replaced");
            assert.equal(COOLDOWNS.get(EXACT.provider), null, "one model that could not be selected does not hold the provider");
            assert.equal(COOLDOWNS.get(EXACT.provider, Date.now(), "opencli-chatgpt-advanced"), null);
            assert.equal(COOLDOWNS.get(EXACT.provider, Date.now(), EXACT.model)?.failureClass, "model_unavailable");
            assert.match(policy.allocationBlocker(EXACT)?.detail ?? "", /reasoning slider/u);
            COOLDOWNS.clear(EXACT.provider);
            let observedAt = Date.now();
            let healthStatus = 503;
            let healthChecks = 0;
            policy.setManagedTransportReadiness(
                new ManagedTransportReadiness(
                    async () => {
                        healthChecks += 1;
                        return Response.json(
                            healthStatus === 503
                                ? { provider: "opencli", status: "unhealthy", error: "Browser Bridge no-extension." }
                                : { provider: "opencli", status: "ok" },
                            { status: healthStatus }
                        );
                    },
                    () => observedAt
                )
            );
            const unavailable = await post("transport-offline", constrained, owner);
            assert.equal(unavailable.status, 400);
            assert.match(JSON.stringify(unavailable.body), /Browser Bridge no-extension/u);
            const inventory = await manager.providerInventory("orchestrator");
            assert.deepEqual(
                inventory.providers.filter(({ eligibility }) => eligibility.status === "preferred").map(({ id }) => id),
                ["claude"]
            );
            assert.equal(opencliTasks.length, 5, "unavailable browser transport was not launched");
            assert.equal(acpPrompts.length, 1, "exact intent did not fall back");
            assert.equal(healthChecks, 1, "the advisory read shares the bounded transport observation");
            healthStatus = 200;
            observedAt += 5000;
            const healthy = await post("transport-healthy", constrained, owner);
            assert.equal(healthy.status, 200);
            assert.equal(opencliTasks.length, 6);
            assert.deepEqual(policy.config, original);
            await assert.rejects(
                manager.executeTurn({
                    sessionId: "child-smuggled-root",
                    role: "explorer",
                    parentSessionId: "default-root",
                    cwd: REPO_ROOT,
                    systemPrompt: "",
                    promptOrTask: "invalid",
                    rootRoutingIntent: EXACT
                }),
                /Root routing intent requires/u
            );
            await assert.rejects(
                manager.executeTurn({
                    sessionId: "root-smuggled-child",
                    role: "orchestrator",
                    cwd: REPO_ROOT,
                    systemPrompt: "",
                    promptOrTask: "invalid",
                    routingConstraint: EXACT
                }),
                /authorized child/u
            );
        } finally {
            COOLDOWNS.clear(EXACT.provider);
            await manager.closeAllSessions();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            for (const [key, value] of Object.entries(originals)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    }
);
